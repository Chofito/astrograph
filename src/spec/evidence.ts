import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import Ajv2020, { type ErrorObject } from "ajv/dist/2020";
import { INDEX_DIR } from "../core/config";
import { EXPRESSION_OR_COMMAND_FIELDS, STABLE_ID_PATTERN } from "./schema";
import type { JsonValue, SourceLocation, SpecDiagnostic, SpecDocument } from "./types";
import { canonicalJson } from "./validate";
import { childPointer, parseJsonCompatibleYaml, type SourceMap } from "./yaml";

export const EVIDENCE_SCHEMA_VERSION = 1 as const;
export const MAX_OBSERVATION_BYTES = 32 * 1024;

export type ObservationStatus = "observed" | "skipped" | "setup-failed" | "error";

export interface ObservationRecord {
	rule: string;
	operation: string;
	case: string;
	status: ObservationStatus;
	actual?: JsonValue;
	source?: string;
	message?: string;
	specRevision?: string;
	sourceRevision?: string;
}

export interface EvidenceDocument {
	version: 1;
	specRevision: string;
	sourceRevision: string;
	observations: ObservationRecord[];
}

export interface EvidenceValidationSuccess {
	ok: true;
	file: string;
	document: EvidenceDocument;
	diagnostics: [];
}

export interface EvidenceValidationFailure {
	ok: false;
	file: string;
	diagnostics: SpecDiagnostic[];
}

export type EvidenceValidationResult = EvidenceValidationSuccess | EvidenceValidationFailure;

export interface SourceRevisionInfo {
	revision: string;
	kind: "git-clean" | "git-dirty" | "tree";
	head?: string;
	dirtyFiles: string[];
}

export type CaseOutcome = "pass" | "mismatch" | "stale" | "missing" | "skipped" | "setup-failed" | "error";

export type StaleReason = "spec-revision" | "source-revision";

export interface CaseEvaluation {
	ruleId: string;
	ruleTitle: string;
	operation: string;
	caseName: string;
	input: JsonValue;
	expected: JsonValue;
	outcome: CaseOutcome;
	actual?: JsonValue;
	source?: string;
	message?: string;
	specRevision: string;
	sourceRevision: string;
	observedSpecRevision?: string;
	observedSourceRevision?: string;
	staleReasons?: StaleReason[];
}

export type OutcomeCounts = Record<CaseOutcome, number>;

export interface OperationEvidenceSummary {
	operation: string;
	title: string;
	counts: OutcomeCounts;
	cases: CaseEvaluation[];
}

export interface EvidenceEvaluation {
	specFile?: string;
	evidenceFile?: string;
	specRevision: string;
	sourceRevision: string;
	passed: boolean;
	counts: OutcomeCounts;
	cases: CaseEvaluation[];
	operations: OperationEvidenceSummary[];
	unmatchedObservations: ObservationRecord[];
}

export const EVIDENCE_SCHEMA = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	$id: "https://www.chofito.dev/astrograph/schemas/evidence.v1.json",
	title: "Astrograph Observation Evidence (v1, experimental)",
	type: "object",
	required: ["version", "specRevision", "sourceRevision", "observations"],
	additionalProperties: false,
	properties: {
		version: {
			type: "integer",
			const: EVIDENCE_SCHEMA_VERSION,
		},
		specRevision: { $ref: "#/$defs/nonEmptyString" },
		sourceRevision: { $ref: "#/$defs/nonEmptyString" },
		observations: {
			type: "array",
			items: { $ref: "#/$defs/observation" },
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
		jsonValue: {
			type: ["object", "array", "string", "number", "boolean", "null"],
		},
		observation: {
			type: "object",
			required: ["rule", "operation", "case", "status"],
			additionalProperties: false,
			properties: {
				rule: { $ref: "#/$defs/stableId" },
				operation: { $ref: "#/$defs/stableId" },
				case: { $ref: "#/$defs/nonEmptyString" },
				status: {
					type: "string",
					enum: ["observed", "skipped", "setup-failed", "error"],
				},
				actual: { $ref: "#/$defs/jsonValue" },
				source: { $ref: "#/$defs/nonEmptyString" },
				message: { $ref: "#/$defs/nonEmptyString" },
				specRevision: { $ref: "#/$defs/nonEmptyString" },
				sourceRevision: { $ref: "#/$defs/nonEmptyString" },
			},
		},
	},
} as const;

const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
const compiledValidate = ajv.compile(EVIDENCE_SCHEMA);

/** Deterministic revision digest of an approved spec document (independent of YAML formatting/comments). */
export function computeSpecRevision(document: SpecDocument): string {
	const digest = createHash("sha256")
		.update(canonicalJson(document as unknown as JsonValue))
		.digest("hex");
	return `sha256:${digest}`;
}

const TREE_EXCLUDES = new Set([
	".git",
	INDEX_DIR,
	"node_modules",
	"vendor",
	"dist",
	"build",
	"out",
	"coverage",
	".next",
]);

/**
 * Computes a deterministic source revision for a project directory.
 * - Clean git repository: `git:<HEAD>`
 * - Dirty git repository (staged, unstaged, deleted, or untracked non-ignored files outside `.astrograph/`):
 *   `git:<HEAD>+dirty:<sha256-prefix-16>`
 * - Outside git (or unborn HEAD): `tree:<sha256>` over sorted non-excluded project files.
 */
export function computeSourceRevision(projectDir: string): SourceRevisionInfo {
	const root = resolve(projectDir);
	const headResult = Bun.spawnSync(["git", "rev-parse", "--verify", "HEAD"], {
		cwd: root,
		stdout: "pipe",
		stderr: "pipe",
	});

	if (headResult.exitCode === 0) {
		const head = headResult.stdout.toString("utf8").trim();
		const topResult = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], {
			cwd: root,
			stdout: "pipe",
			stderr: "pipe",
		});
		const gitRoot = topResult.exitCode === 0 ? resolve(topResult.stdout.toString("utf8").trim()) : root;
		const relSubdir = relative(gitRoot, root).replace(/\\/g, "/");
		const indexPrefix = relSubdir ? `${relSubdir}/${INDEX_DIR}` : INDEX_DIR;

		// Without these options `git status` also writes the index of the repository and can run a program it names.
		const options = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
		const statusResult = Bun.spawnSync(
			["git", ...options, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."],
			{ cwd: root, stdout: "pipe", stderr: "pipe" },
		);

		if (statusResult.exitCode === 0) {
			const dirtyPaths = parsePorcelainZ(statusResult.stdout.toString("utf8")).filter(
				(p) =>
					p !== INDEX_DIR && !p.startsWith(`${INDEX_DIR}/`) && p !== indexPrefix && !p.startsWith(`${indexPrefix}/`),
			);
			const uniqueSorted = [...new Set(dirtyPaths)].sort();
			if (uniqueSorted.length === 0) {
				return { revision: `git:${head}`, kind: "git-clean", head, dirtyFiles: [] };
			}
			const hash = createHash("sha256");
			for (const rel of uniqueSorted) {
				hashFileEntry(hash, gitRoot, rel);
			}
			const dirtyDigest = hash.digest("hex").slice(0, 16);
			return {
				revision: `git:${head}+dirty:${dirtyDigest}`,
				kind: "git-dirty",
				head,
				dirtyFiles: uniqueSorted,
			};
		}
	}

	const files = walkTreeFiles(root);
	const hash = createHash("sha256");
	for (const rel of files) {
		hashFileEntry(hash, root, rel);
	}
	return {
		revision: `tree:${hash.digest("hex")}`,
		kind: "tree",
		dirtyFiles: [],
	};
}

function parsePorcelainZ(raw: string): string[] {
	if (!raw) return [];
	const parts = raw.split("\0");
	const paths: string[] = [];
	for (let i = 0; i < parts.length; i++) {
		const entry = parts[i];
		if (!entry || entry.length < 4) continue;
		const status = entry.slice(0, 2);
		const filePath = entry.slice(3).replace(/\\/g, "/");
		if (filePath) paths.push(filePath);
		// Renamed or copied entries include the original path as the next NUL-delimited token.
		if (status.includes("R") || status.includes("C")) {
			const orig = parts[++i];
			if (orig) paths.push(orig.replace(/\\/g, "/"));
		}
	}
	return paths;
}

function hashFileEntry(hash: ReturnType<typeof createHash>, root: string, rel: string): void {
	const abs = join(root, rel);
	hash.update(`path:${rel}\0`);
	if (!existsSync(abs)) {
		hash.update("deleted\0");
		return;
	}
	const st = lstatSync(abs);
	if (st.isDirectory()) {
		hash.update("dir\0");
		return;
	}
	if (st.isSymbolicLink()) {
		hash.update(`symlink:${st.size}\0`);
		return;
	}
	hash.update("file:");
	hash.update(readFileSync(abs));
	hash.update("\0");
}

function walkTreeFiles(root: string): string[] {
	const out: string[] = [];
	const visit = (dir: string) => {
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}
		entries.sort();
		for (const name of entries) {
			if (TREE_EXCLUDES.has(name)) continue;
			const abs = join(dir, name);
			let st: ReturnType<typeof lstatSync>;
			try {
				st = lstatSync(abs);
			} catch {
				continue;
			}
			if (st.isDirectory()) {
				visit(abs);
			} else if (st.isFile()) {
				out.push(relative(root, abs).replace(/\\/g, "/"));
			}
		}
	};
	visit(root);
	out.sort();
	return out;
}

export function validateEvidenceSchema(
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
		const message = EXPRESSION_OR_COMMAND_FIELDS.has(normalized)
			? `unsupported expression/command field "${prop}" is not allowed in evidence v${EVIDENCE_SCHEMA_VERSION}`
			: `unknown property "${prop}" is not allowed in evidence v${EVIDENCE_SCHEMA_VERSION}`;
		return { stage: "schema", file, location, pointer: propPointer, message };
	}

	const location = sourceMap.values.get(basePointer) ?? sourceMap.keys.get(basePointer);

	if (err.keyword === "const" && basePointer === "/version") {
		return {
			stage: "schema",
			file,
			location,
			pointer: basePointer,
			message: `unsupported evidence version; expected ${EVIDENCE_SCHEMA_VERSION}`,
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
	if (err.keyword === "enum") {
		const allowed = ((err.params as { allowedValues?: string[] }).allowedValues ?? []).join(", ");
		return {
			stage: "schema",
			file,
			location,
			pointer: basePointer,
			message: `must be one of: ${allowed}`,
		};
	}
	if (err.keyword === "pattern") {
		if (err.schemaPath.includes("/stableId/")) {
			return {
				stage: "schema",
				file,
				location,
				pointer: basePointer,
				message: 'invalid identifier; use lowercase segments separated by ".", "-", or "_"',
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
	return {
		stage: "schema",
		file,
		location,
		pointer: basePointer,
		message: err.message ?? "schema validation failed",
	};
}

export function validateEvidenceSemantics(
	document: EvidenceDocument,
	sourceMap: SourceMap,
	file: string,
): SpecDiagnostic[] {
	const diagnostics: SpecDiagnostic[] = [];
	const loc = (pointer: string): SourceLocation | undefined =>
		sourceMap.values.get(pointer) ?? sourceMap.keys.get(pointer);
	const pushError = (message: string, pointer: string) => {
		diagnostics.push({ stage: "semantic", file, location: loc(pointer), pointer, message });
	};

	const seenKeys = new Map<string, SourceLocation | undefined>();
	for (let i = 0; i < document.observations.length; i++) {
		const obs = document.observations[i];
		if (!obs) continue;
		const obsPtr = childPointer("/observations", i);
		const normalizedCase = obs.case.trim();
		const key = observationKey(obs.rule, obs.operation, normalizedCase);

		if (seenKeys.has(key)) {
			const existing = seenKeys.get(key);
			const suffix = existing ? ` (first defined at line ${existing.line})` : "";
			pushError(
				`duplicate observation for rule "${obs.rule}", operation "${obs.operation}", case "${obs.case}"${suffix}`,
				obsPtr,
			);
		} else {
			seenKeys.set(key, loc(obsPtr));
		}

		if (obs.status === "observed" && obs.actual === undefined) {
			pushError('observation with status "observed" must include an "actual" value', obsPtr);
		}

		if (obs.actual !== undefined) {
			const byteLength = Buffer.byteLength(canonicalJson(obs.actual), "utf8");
			if (byteLength > MAX_OBSERVATION_BYTES) {
				pushError(
					`observation "actual" payload exceeds bounded limit of ${MAX_OBSERVATION_BYTES} bytes (${byteLength} bytes)`,
					childPointer(obsPtr, "actual"),
				);
			}
		}
	}

	return diagnostics;
}

export function validateEvidenceSource(source: string, file: string): EvidenceValidationResult {
	const parsed = parseJsonCompatibleYaml(source, file);
	if (parsed.diagnostics.length > 0) {
		return { ok: false, file, diagnostics: parsed.diagnostics };
	}

	const schemaDiagnostics = validateEvidenceSchema(parsed.value, parsed.sourceMap, file);
	if (schemaDiagnostics.length > 0) {
		return { ok: false, file, diagnostics: schemaDiagnostics };
	}

	const document = parsed.value as unknown as EvidenceDocument;
	const semanticDiagnostics = validateEvidenceSemantics(document, parsed.sourceMap, file);
	if (semanticDiagnostics.length > 0) {
		return { ok: false, file, diagnostics: semanticDiagnostics };
	}

	return { ok: true, file, document, diagnostics: [] };
}

export function validateEvidenceFile(filePath: string, displayName = filePath): EvidenceValidationResult {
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

	return validateEvidenceSource(source, displayName);
}

function observationKey(rule: string, operation: string, caseName: string): string {
	return `${rule}\0${operation}\0${caseName.trim()}`;
}

function emptyCounts(): OutcomeCounts {
	return {
		pass: 0,
		mismatch: 0,
		stale: 0,
		missing: 0,
		skipped: 0,
		"setup-failed": 0,
		error: 0,
	};
}

/**
 * Compares independent, revision-specific observations against an approved spec.
 * Missing, skipped, setup-failed, error, and stale observations can never pass.
 */
export function evaluateEvidence(input: {
	spec: SpecDocument;
	specFile?: string;
	sourceRevision: string;
	evidence?: EvidenceDocument;
	evidenceFile?: string;
}): EvidenceEvaluation {
	const { spec, specFile, sourceRevision, evidence, evidenceFile } = input;
	const specRevision = computeSpecRevision(spec);

	const obsByKey = new Map<string, ObservationRecord>();
	const matchedKeys = new Set<string>();
	for (const obs of evidence?.observations ?? []) {
		obsByKey.set(observationKey(obs.rule, obs.operation, obs.case), obs);
	}

	const cases: CaseEvaluation[] = [];
	const counts = emptyCounts();
	const casesByOp = new Map<string, CaseEvaluation[]>();

	for (const rule of spec.rules) {
		for (const example of rule.examples) {
			const ops = example.operation ? [example.operation] : rule.operations;
			const expectedCanonical = canonicalJson(example.expected);

			for (const opId of ops) {
				const key = observationKey(rule.id, opId, example.name);
				const obs = obsByKey.get(key);
				let evaluation: CaseEvaluation;

				if (!obs || !evidence) {
					evaluation = {
						ruleId: rule.id,
						ruleTitle: rule.title,
						operation: opId,
						caseName: example.name,
						input: example.input,
						expected: example.expected,
						outcome: "missing",
						message: "no observation recorded for this rule, operation, and case",
						specRevision,
						sourceRevision,
					};
				} else {
					matchedKeys.add(key);
					const obsSpecRev = obs.specRevision ?? evidence.specRevision;
					const obsSourceRev = obs.sourceRevision ?? evidence.sourceRevision;
					const staleReasons: StaleReason[] = [];
					if (obsSpecRev !== specRevision) staleReasons.push("spec-revision");
					if (obsSourceRev !== sourceRevision) staleReasons.push("source-revision");

					if (staleReasons.length > 0) {
						evaluation = {
							ruleId: rule.id,
							ruleTitle: rule.title,
							operation: opId,
							caseName: example.name,
							input: example.input,
							expected: example.expected,
							actual: obs.actual,
							outcome: "stale",
							source: obs.source,
							message: `observation revision does not match current ${staleReasons.join(" and ")}`,
							specRevision,
							sourceRevision,
							observedSpecRevision: obsSpecRev,
							observedSourceRevision: obsSourceRev,
							staleReasons,
						};
					} else if (obs.status === "skipped" || obs.status === "setup-failed" || obs.status === "error") {
						evaluation = {
							ruleId: rule.id,
							ruleTitle: rule.title,
							operation: opId,
							caseName: example.name,
							input: example.input,
							expected: example.expected,
							actual: obs.actual,
							outcome: obs.status,
							source: obs.source,
							message: obs.message ?? `observation status is "${obs.status}"`,
							specRevision,
							sourceRevision,
							observedSpecRevision: obsSpecRev,
							observedSourceRevision: obsSourceRev,
						};
					} else {
						const actualCanonical = canonicalJson(obs.actual as JsonValue);
						const outcome: CaseOutcome = actualCanonical === expectedCanonical ? "pass" : "mismatch";
						evaluation = {
							ruleId: rule.id,
							ruleTitle: rule.title,
							operation: opId,
							caseName: example.name,
							input: example.input,
							expected: example.expected,
							actual: obs.actual,
							outcome,
							source: obs.source,
							message: outcome === "mismatch" ? "observed outcome differs from approved expectation" : obs.message,
							specRevision,
							sourceRevision,
							observedSpecRevision: obsSpecRev,
							observedSourceRevision: obsSourceRev,
						};
					}
				}

				counts[evaluation.outcome]++;
				cases.push(evaluation);
				const opCases = casesByOp.get(opId) ?? [];
				opCases.push(evaluation);
				casesByOp.set(opId, opCases);
			}
		}
	}

	const operations: OperationEvidenceSummary[] = spec.operations.map((op) => {
		const opCases = casesByOp.get(op.id) ?? [];
		const opCounts = emptyCounts();
		for (const c of opCases) opCounts[c.outcome]++;
		return {
			operation: op.id,
			title: op.title,
			counts: opCounts,
			cases: opCases,
		};
	});

	const unmatchedObservations = (evidence?.observations ?? []).filter(
		(obs) => !matchedKeys.has(observationKey(obs.rule, obs.operation, obs.case)),
	);

	const passed = cases.length > 0 && counts.pass === cases.length;

	return {
		specFile,
		evidenceFile,
		specRevision,
		sourceRevision,
		passed,
		counts,
		cases,
		operations,
		unmatchedObservations,
	};
}
