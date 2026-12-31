import { readFileSync, statSync } from "node:fs";
import Ajv2020, { type ErrorObject } from "ajv/dist/2020";
import { type Graph, type SymbolInfo, splitPathQualifiedSymbol } from "../core";
import { EXPRESSION_OR_COMMAND_FIELDS, RUNTIME_RESULT_FIELDS, STABLE_ID_PATTERN } from "./schema";
import type { JsonValue, SourceLocation, SpecDiagnostic, SpecDocument, SpecOperation } from "./types";
import { childPointer, parseJsonCompatibleYaml, type SourceMap } from "./yaml";

export const BINDINGS_SCHEMA_VERSION = 1 as const;

export interface OperationBinding {
	operation: string;
	symbol: string;
}

export interface BindingsDocument {
	version: 1;
	bindings: OperationBinding[];
}

export interface BindingsValidationSuccess {
	ok: true;
	file: string;
	document: BindingsDocument;
	diagnostics: [];
}

export interface BindingsValidationFailure {
	ok: false;
	file: string;
	diagnostics: SpecDiagnostic[];
}

export type BindingsValidationResult = BindingsValidationSuccess | BindingsValidationFailure;

export type BindingEntryStatus = "bound" | "missing" | "ambiguous";
export type OperationBindingStatus = "bound" | "unbound" | "missing" | "ambiguous";

export interface ResolvedBindingEntry {
	operation: string;
	target: string;
	status: BindingEntryStatus;
	symbol?: SymbolInfo;
	candidates: SymbolInfo[];
	reason?: string;
	/** Static path-to-symbol links never constitute behavioral evidence. */
	evidence: "none";
}

export interface OperationBindingSummary {
	operation: SpecOperation;
	rules: { id: string; title: string }[];
	status: OperationBindingStatus;
	entries: ResolvedBindingEntry[];
	evidence: "none";
}

export interface BindingsResolution {
	specFile?: string;
	bindingsFile?: string;
	operations: OperationBindingSummary[];
	/** Bindings whose operation ID is not declared in the given spec. */
	extraBindings: ResolvedBindingEntry[];
}

export interface ReverseBindingLookup {
	query: string;
	status: "resolved" | "ambiguous" | "missing";
	symbol?: SymbolInfo;
	candidates: SymbolInfo[];
	reason?: string;
	operations: { id: string; title?: string; target: string }[];
	rules: { id: string; title: string; operations: string[] }[];
	evidence: "none";
}

export const BINDINGS_SCHEMA = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	$id: "https://www.chofito.dev/astrograph/schemas/bindings.v1.json",
	title: "Astrograph Operation Bindings (v1, experimental)",
	type: "object",
	required: ["version", "bindings"],
	additionalProperties: false,
	properties: {
		version: {
			type: "integer",
			const: BINDINGS_SCHEMA_VERSION,
		},
		bindings: {
			type: "array",
			items: { $ref: "#/$defs/binding" },
		},
	},
	$defs: {
		stableId: {
			type: "string",
			pattern: STABLE_ID_PATTERN,
		},
		nonEmptyString: {
			type: "string",
			minLength: 1,
			pattern: "\\S",
		},
		binding: {
			type: "object",
			required: ["operation", "symbol"],
			additionalProperties: false,
			properties: {
				operation: { $ref: "#/$defs/stableId" },
				symbol: { $ref: "#/$defs/nonEmptyString" },
			},
		},
	},
} as const;

const SYMBOL_ID_FIELDS = new Set(["id", "symbolid", "nodeid", "sqliteid"]);

const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
const compiledValidate = ajv.compile(BINDINGS_SCHEMA);

export function validateBindingsSchema(
	value: JsonValue | undefined,
	sourceMap: SourceMap,
	file: string,
): SpecDiagnostic[] {
	if (compiledValidate(value)) return [];
	const errors = compiledValidate.errors ?? [];
	const typeErrorPaths = new Set(errors.filter((e) => e.keyword === "type").map((e) => e.instancePath));
	const diagnostics: SpecDiagnostic[] = [];
	for (const err of errors) {
		if (err.keyword === "const" && typeErrorPaths.has(err.instancePath)) continue;
		diagnostics.push(formatAjvError(err, sourceMap, file));
	}
	return diagnostics;
}

function formatAjvError(err: ErrorObject, sourceMap: SourceMap, file: string): SpecDiagnostic {
	const basePointer = err.instancePath;

	if (err.keyword === "additionalProperties") {
		const prop = String((err.params as { additionalProperty?: string }).additionalProperty ?? "");
		const propPointer = childPointer(basePointer, prop);
		const location =
			sourceMap.keys.get(propPointer) ?? sourceMap.values.get(propPointer) ?? sourceMap.values.get(basePointer);
		const normalized = prop.toLowerCase();

		let message: string;
		if (SYMBOL_ID_FIELDS.has(normalized)) {
			message = `bindings cannot persist SQLite symbol ID field "${prop}"; use a path-qualified "symbol" such as "src/file.ts:Symbol"`;
		} else if (RUNTIME_RESULT_FIELDS.has(normalized)) {
			message = `bindings file cannot contain runtime/verification field "${prop}"; static bindings are not behavioral evidence`;
		} else if (EXPRESSION_OR_COMMAND_FIELDS.has(normalized)) {
			message = `unsupported expression/command field "${prop}" is not allowed in bindings v${BINDINGS_SCHEMA_VERSION}`;
		} else {
			message = `unknown property "${prop}" is not allowed in bindings v${BINDINGS_SCHEMA_VERSION}`;
		}
		return { stage: "schema", file, location, pointer: propPointer, message };
	}

	const location = sourceMap.values.get(basePointer) ?? sourceMap.keys.get(basePointer);

	if (err.keyword === "const" && basePointer === "/version") {
		return {
			stage: "schema",
			file,
			location,
			pointer: basePointer,
			message: `unsupported bindings version; expected ${BINDINGS_SCHEMA_VERSION}`,
		};
	}
	if (err.keyword === "required") {
		const missing = String((err.params as { missingProperty?: string }).missingProperty ?? "");
		return {
			stage: "schema",
			file,
			location,
			pointer: basePointer,
			message: `missing required property "${missing}"`,
		};
	}
	if (err.keyword === "pattern") {
		if (err.schemaPath.includes("/stableId/")) {
			return {
				stage: "schema",
				file,
				location,
				pointer: basePointer,
				message:
					'invalid operation identifier; use lowercase segments separated by ".", "-", or "_" (for example "navigation.callers")',
			};
		}
		if (err.schemaPath.includes("/nonEmptyString/")) {
			return {
				stage: "schema",
				file,
				location,
				pointer: basePointer,
				message: "must contain at least one non-whitespace character",
			};
		}
	}
	if (err.keyword === "type") {
		return {
			stage: "schema",
			file,
			location,
			pointer: basePointer,
			message: `invalid type: ${err.message ?? "unexpected type"}`,
		};
	}
	return {
		stage: "schema",
		file,
		location,
		pointer: basePointer,
		message: err.message ?? "schema validation failed",
	};
}

export function validateBindingsSemantics(
	document: BindingsDocument,
	sourceMap: SourceMap,
	file: string,
): SpecDiagnostic[] {
	const diagnostics: SpecDiagnostic[] = [];
	const loc = (pointer: string): SourceLocation | undefined =>
		sourceMap.values.get(pointer) ?? sourceMap.keys.get(pointer);
	const pushError = (message: string, pointer: string) => {
		diagnostics.push({ stage: "semantic", file, location: loc(pointer), pointer, message });
	};

	const seen = new Map<string, SourceLocation | undefined>();
	for (let i = 0; i < document.bindings.length; i++) {
		const entry = document.bindings[i];
		if (!entry) continue;
		const entryPtr = childPointer("/bindings", i);
		const symbolPtr = childPointer(entryPtr, "symbol");
		const trimmed = entry.symbol.trim();

		if (/^#?\d+$/.test(trimmed)) {
			pushError(
				`bindings cannot persist a SQLite symbol ID ("${trimmed}"); use a path-qualified symbol such as "src/file.ts:Symbol"`,
				symbolPtr,
			);
			continue;
		}

		const split = splitPathQualifiedSymbol(trimmed);
		let normalizedTarget = trimmed;
		if (split) {
			if (!split.path || !split.symbol) {
				pushError(
					`invalid path-qualified symbol "${entry.symbol}"; expected "path:qualifiedName" (for example "src/core/graph.ts:Graph.callers")`,
					symbolPtr,
				);
				continue;
			}
			normalizedTarget = `${split.path}:${split.symbol}`;
		}

		const key = `${entry.operation}\0${normalizedTarget}`;
		const existing = seen.get(key);
		if (seen.has(key)) {
			const suffix = existing ? ` (first defined at line ${existing.line})` : "";
			pushError(
				`duplicate binding for operation "${entry.operation}" and symbol "${normalizedTarget}"${suffix}`,
				entryPtr,
			);
		} else {
			seen.set(key, loc(entryPtr));
		}
	}

	return diagnostics;
}

export function validateBindingsSource(source: string, file: string): BindingsValidationResult {
	const parsed = parseJsonCompatibleYaml(source, file);
	if (parsed.diagnostics.length > 0) {
		return { ok: false, file, diagnostics: parsed.diagnostics };
	}

	const schemaDiagnostics = validateBindingsSchema(parsed.value, parsed.sourceMap, file);
	if (schemaDiagnostics.length > 0) {
		return { ok: false, file, diagnostics: schemaDiagnostics };
	}

	const document = parsed.value as unknown as BindingsDocument;
	const semanticDiagnostics = validateBindingsSemantics(document, parsed.sourceMap, file);
	if (semanticDiagnostics.length > 0) {
		return { ok: false, file, diagnostics: semanticDiagnostics };
	}

	return { ok: true, file, document, diagnostics: [] };
}

export function validateBindingsFile(filePath: string, displayName = filePath): BindingsValidationResult {
	let source: string;
	try {
		const stats = statSync(filePath);
		if (!stats.isFile()) {
			return {
				ok: false,
				file: displayName,
				diagnostics: [{ stage: "io", file: displayName, message: "path is not a regular file" }],
			};
		}
		source = readFileSync(filePath, "utf8");
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			file: displayName,
			diagnostics: [{ stage: "io", file: displayName, message: `cannot read file: ${message}` }],
		};
	}

	return validateBindingsSource(source, displayName);
}

function resolveBindingEntry(entry: OperationBinding, graph?: Graph): ResolvedBindingEntry {
	if (!graph) {
		return {
			operation: entry.operation,
			target: entry.symbol.trim(),
			status: "missing",
			candidates: [],
			reason: "no project index available to resolve binding; run `astrograph init` in the project directory",
			evidence: "none",
		};
	}
	const resolved = graph.resolveStrict(entry.symbol, { requirePath: true });
	if (resolved.status === "exact" && resolved.symbol) {
		return {
			operation: entry.operation,
			target: entry.symbol.trim(),
			status: "bound",
			symbol: resolved.symbol,
			candidates: [],
			evidence: "none",
		};
	}
	return {
		operation: entry.operation,
		target: entry.symbol.trim(),
		status: resolved.status === "ambiguous" ? "ambiguous" : "missing",
		candidates: resolved.candidates,
		reason: resolved.reason,
		evidence: "none",
	};
}

export function resolveBindings(input: {
	spec: SpecDocument;
	specFile?: string;
	bindings?: BindingsDocument;
	bindingsFile?: string;
	graph?: Graph;
}): BindingsResolution {
	const { spec, specFile, bindings, bindingsFile, graph } = input;
	const rulesByOp = new Map<string, { id: string; title: string }[]>();
	for (const rule of spec.rules) {
		for (const opId of rule.operations) {
			const list = rulesByOp.get(opId) ?? [];
			list.push({ id: rule.id, title: rule.title });
			rulesByOp.set(opId, list);
		}
	}

	const entriesByOp = new Map<string, OperationBinding[]>();
	const declaredOpIds = new Set(spec.operations.map((o) => o.id));
	const extraRaw: OperationBinding[] = [];

	for (const binding of bindings?.bindings ?? []) {
		if (!declaredOpIds.has(binding.operation)) {
			extraRaw.push(binding);
			continue;
		}
		const list = entriesByOp.get(binding.operation) ?? [];
		list.push(binding);
		entriesByOp.set(binding.operation, list);
	}

	const operations: OperationBindingSummary[] = spec.operations.map((operation) => {
		const rawEntries = entriesByOp.get(operation.id) ?? [];
		const rules = rulesByOp.get(operation.id) ?? [];
		if (rawEntries.length === 0) {
			return {
				operation,
				rules,
				status: "unbound",
				entries: [],
				evidence: "none",
			};
		}
		const resolved = rawEntries.map((entry) => resolveBindingEntry(entry, graph));
		let status: OperationBindingStatus = "bound";
		if (resolved.some((e) => e.status === "missing")) {
			status = "missing";
		} else if (resolved.some((e) => e.status === "ambiguous")) {
			status = "ambiguous";
		}
		return {
			operation,
			rules,
			status,
			entries: resolved,
			evidence: "none",
		};
	});

	const extraBindings = extraRaw.map((entry) => resolveBindingEntry(entry, graph));

	return {
		specFile,
		bindingsFile,
		operations,
		extraBindings,
	};
}

/** Reverse lookup from a qualified entry point (e.g. `src/core/graph.ts:Graph.callers`) to mapped operations and rules. */
export function reverseLookupBindings(input: {
	graph: Graph;
	spec: SpecDocument;
	bindings?: BindingsDocument;
	target: string;
}): ReverseBindingLookup {
	const { graph, spec, bindings, target } = input;
	const resolvedTarget = graph.resolveStrict(target, { requirePath: false });
	if (resolvedTarget.status !== "exact" || !resolvedTarget.symbol) {
		return {
			query: target,
			status: resolvedTarget.status === "ambiguous" ? "ambiguous" : "missing",
			candidates: resolvedTarget.candidates,
			reason: resolvedTarget.reason,
			operations: [],
			rules: [],
			evidence: "none",
		};
	}

	const symbol = resolvedTarget.symbol;
	const resolution = resolveBindings({ spec, bindings, graph });
	const matchedOps: { id: string; title?: string; target: string }[] = [];
	const matchedOpIds = new Set<string>();

	for (const opSummary of resolution.operations) {
		for (const entry of opSummary.entries) {
			if (entry.status === "bound" && entry.symbol?.id === symbol.id) {
				if (!matchedOpIds.has(opSummary.operation.id)) {
					matchedOpIds.add(opSummary.operation.id);
					matchedOps.push({
						id: opSummary.operation.id,
						title: opSummary.operation.title,
						target: entry.target,
					});
				}
			}
		}
	}

	for (const extra of resolution.extraBindings) {
		if (extra.status === "bound" && extra.symbol?.id === symbol.id && !matchedOpIds.has(extra.operation)) {
			matchedOpIds.add(extra.operation);
			matchedOps.push({ id: extra.operation, target: extra.target });
		}
	}

	const rules = spec.rules
		.filter((rule) => rule.operations.some((opId) => matchedOpIds.has(opId)))
		.map((rule) => ({
			id: rule.id,
			title: rule.title,
			operations: rule.operations.filter((opId) => matchedOpIds.has(opId)),
		}));

	return {
		query: target,
		status: "resolved",
		symbol,
		candidates: [],
		operations: matchedOps,
		rules,
		evidence: "none",
	};
}
