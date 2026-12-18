import { readFileSync, statSync } from "node:fs";
import { validateSpecSchema } from "./schema";
import type {
	JsonValue,
	PlannedCheck,
	SourceLocation,
	SpecDiagnostic,
	SpecDocument,
	SpecValidationResult,
} from "./types";
import { childPointer, parseJsonCompatibleYaml, type SourceMap } from "./yaml";

/** Deterministic JSON serialization with sorted object keys; strictly distinguishes numbers from strings. */
export function canonicalJson(value: JsonValue): string {
	if (value === null) return "null";
	if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
	if (typeof value === "number") return JSON.stringify(Object.is(value, -0) ? 0 : value);
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;

	const keys = Object.keys(value).sort();
	const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key] as JsonValue)}`);
	return `{${entries.join(",")}}`;
}

interface ExpectationRecord {
	canonicalExpected: string;
	ruleId: string;
	exampleName: string;
	location?: SourceLocation;
}

/** Separate semantic pass: duplicate IDs, unknown operations, duplicate case names, conflicting expectations. */
export function validateSpecSemantics(document: SpecDocument, sourceMap: SourceMap, file: string): SpecDiagnostic[] {
	const diagnostics: SpecDiagnostic[] = [];
	const loc = (pointer: string): SourceLocation | undefined =>
		sourceMap.values.get(pointer) ?? sourceMap.keys.get(pointer);

	const pushError = (message: string, pointer: string) => {
		diagnostics.push({ stage: "semantic", file, location: loc(pointer), pointer, message });
	};

	const knownOperations = new Map<string, SourceLocation | undefined>();
	for (let i = 0; i < document.operations.length; i++) {
		const op = document.operations[i];
		if (!op) continue;
		const idPtr = childPointer(childPointer("/operations", i), "id");
		const existing = knownOperations.get(op.id);
		if (knownOperations.has(op.id)) {
			const suffix = existing ? ` (first defined at line ${existing.line})` : "";
			pushError(`duplicate operation id "${op.id}"${suffix}`, idPtr);
		} else {
			knownOperations.set(op.id, loc(idPtr));
		}
	}

	const seenRuleIds = new Map<string, SourceLocation | undefined>();
	const expectationsByOpInput = new Map<string, ExpectationRecord>();

	for (let rIdx = 0; rIdx < document.rules.length; rIdx++) {
		const rule = document.rules[rIdx];
		if (!rule) continue;
		const rulePtr = childPointer("/rules", rIdx);
		const ruleIdPtr = childPointer(rulePtr, "id");

		if (seenRuleIds.has(rule.id)) {
			const existing = seenRuleIds.get(rule.id);
			const suffix = existing ? ` (first defined at line ${existing.line})` : "";
			pushError(`duplicate rule id "${rule.id}"${suffix}`, ruleIdPtr);
		} else {
			seenRuleIds.set(rule.id, loc(ruleIdPtr));
		}

		const ruleOps = new Map<string, SourceLocation | undefined>();
		for (let oIdx = 0; oIdx < rule.operations.length; oIdx++) {
			const opId = rule.operations[oIdx];
			if (opId === undefined) continue;
			const opPtr = childPointer(childPointer(rulePtr, "operations"), oIdx);
			if (!knownOperations.has(opId)) {
				pushError(`unknown operation "${opId}" in rule "${rule.id}"; declare it in top-level operations`, opPtr);
			} else if (ruleOps.has(opId)) {
				const existing = ruleOps.get(opId);
				const suffix = existing ? ` (first referenced at line ${existing.line})` : "";
				pushError(`duplicate operation "${opId}" in rule "${rule.id}"${suffix}`, opPtr);
			} else {
				ruleOps.set(opId, loc(opPtr));
			}
		}

		const seenExampleNames = new Map<string, SourceLocation | undefined>();
		for (let eIdx = 0; eIdx < rule.examples.length; eIdx++) {
			const example = rule.examples[eIdx];
			if (!example) continue;
			const exPtr = childPointer(childPointer(rulePtr, "examples"), eIdx);
			const namePtr = childPointer(exPtr, "name");
			const normalizedName = example.name.trim();

			if (seenExampleNames.has(normalizedName)) {
				const existing = seenExampleNames.get(normalizedName);
				const suffix = existing ? ` (first defined at line ${existing.line})` : "";
				pushError(`duplicate example name "${example.name}" in rule "${rule.id}"${suffix}`, namePtr);
			} else {
				seenExampleNames.set(normalizedName, loc(namePtr));
			}

			let applicableOps: string[];
			if (example.operation !== undefined) {
				const exOpPtr = childPointer(exPtr, "operation");
				if (!knownOperations.has(example.operation)) {
					pushError(
						`unknown operation "${example.operation}" in example "${example.name}"; declare it in top-level operations`,
						exOpPtr,
					);
					applicableOps = [];
				} else if (!ruleOps.has(example.operation)) {
					pushError(
						`operation "${example.operation}" in example "${example.name}" is not listed in rule "${rule.id}" operations`,
						exOpPtr,
					);
					applicableOps = [];
				} else {
					applicableOps = [example.operation];
				}
			} else {
				applicableOps = [...ruleOps.keys()];
			}

			const canonInput = canonicalJson(example.input);
			const canonExpected = canonicalJson(example.expected);
			const expectedPtr = childPointer(exPtr, "expected");
			const expectedLoc = loc(expectedPtr) ?? loc(exPtr);
			const record: ExpectationRecord = {
				canonicalExpected: canonExpected,
				ruleId: rule.id,
				exampleName: example.name,
				location: expectedLoc,
			};

			// Group conflicts against the same prior example so multi-operation rules emit one clear diagnostic per conflict.
			const conflictsByPrior = new Map<ExpectationRecord, string[]>();
			for (const opId of applicableOps) {
				const key = `${opId}\0${canonInput}`;
				const prior = expectationsByOpInput.get(key);
				if (!prior) {
					expectationsByOpInput.set(key, record);
				} else if (prior.canonicalExpected !== canonExpected) {
					const ops = conflictsByPrior.get(prior);
					if (ops) ops.push(opId);
					else conflictsByPrior.set(prior, [opId]);
				}
			}

			for (const [prior, conflictOps] of conflictsByPrior) {
				const opLabel =
					conflictOps.length === 1 ? `operation "${conflictOps[0]}"` : `operations ${conflictOps.join(", ")}`;
				const priorTarget =
					prior.ruleId === rule.id
						? `example "${prior.exampleName}"`
						: `rule "${prior.ruleId}" example "${prior.exampleName}"`;
				const priorLine = prior.location ? ` at line ${prior.location.line}` : "";
				pushError(
					`conflicting expectation for identical input on ${opLabel} (conflicts with ${priorTarget}${priorLine})`,
					expectedPtr,
				);
			}
		}
	}

	return diagnostics;
}

export function validateSpecSource(source: string, file: string): SpecValidationResult {
	const parsed = parseJsonCompatibleYaml(source, file);
	if (parsed.diagnostics.length > 0) {
		return { ok: false, file, diagnostics: parsed.diagnostics };
	}

	const schemaDiagnostics = validateSpecSchema(parsed.value, parsed.sourceMap, file);
	if (schemaDiagnostics.length > 0) {
		return { ok: false, file, diagnostics: schemaDiagnostics };
	}

	const document = parsed.value as unknown as SpecDocument;
	const semanticDiagnostics = validateSpecSemantics(document, parsed.sourceMap, file);
	if (semanticDiagnostics.length > 0) {
		return { ok: false, file, diagnostics: semanticDiagnostics };
	}

	const plannedChecks: PlannedCheck[] = [];
	for (const rule of document.rules) {
		for (const example of rule.examples) {
			plannedChecks.push({
				ruleId: rule.id,
				exampleName: example.name,
				operations: example.operation ? [example.operation] : [...rule.operations],
				status: "planned",
				evidence: "none",
			});
		}
	}

	return { ok: true, file, document, plannedChecks, sourceMap: parsed.sourceMap, diagnostics: [] };
}

export function validateSpecFile(filePath: string, displayName = filePath): SpecValidationResult {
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

	return validateSpecSource(source, displayName);
}
