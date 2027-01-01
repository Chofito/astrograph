import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	type AffectedResult,
	type Config,
	type Graph,
	indexableNames,
	type Resolution,
	type SymbolInfo,
	splitPathQualifiedSymbol,
} from "../core";
import { INDEX_DIR } from "../core/config";
import { Out } from "../format";
import { type BindingsDocument, type BindingsResolution, type ResolvedBindingEntry, resolveBindings } from "./bindings";
import {
	type CaseEvaluation,
	type CaseOutcome,
	computeSpecRevision,
	type EvidenceDocument,
	type EvidenceEvaluation,
	evaluateEvidence,
} from "./evidence";
import type { JsonValue, SpecDocument, SpecExample, SpecRule } from "./types";
import { canonicalJson } from "./validate";
import { childPointer, type SourceMap } from "./yaml";

export interface RevisionSnapshot {
	label?: string;
	spec: SpecDocument;
	specFile?: string;
	specSourceMap?: SourceMap;
	bindings?: BindingsDocument;
	bindingsFile?: string;
	graph?: Graph;
	sourceRevision?: string;
}

/** `spec` is missing when the baseline does not have it; `specFile` then names the path that was looked for. */
export type BaselineSnapshot = Omit<RevisionSnapshot, "spec"> & { spec?: SpecDocument };

export interface ProposedSnapshot extends RevisionSnapshot {
	sourceRevision: string;
	evidence?: EvidenceDocument;
	evidenceFile?: string;
}

export interface ChangeReviewInput {
	baseline: BaselineSnapshot;
	proposed: ProposedSnapshot;
	changedFiles?: string[];
	/** Files that one of the two indexes skipped: nothing in them counts as removed, added or broken. */
	notCompared?: string[];
	/** Those of `notCompared` that the project has and its index skipped: a symbol missing there may exist. */
	skipped?: string[];
	/** Declared scope file paths or directory prefixes for detecting new unmapped entry points. */
	declaredScope?: string[];
	/** Explicit doc/decision pointers (e.g. DECISIONS.md, docs/rules.md). */
	docs?: string[];
	/** Reverse impact traversal depth for `graph.affected`. Default 3. */
	depth?: number;
}

export type BindingReviewStatus =
	| "bound"
	| "planned"
	| "missing-binding"
	| "ambiguous-binding"
	| "removed-binding"
	| "unresolved-binding";

export type CaseReviewKind =
	| "removed-baseline-case"
	| "expectation-changed"
	| "input-changed"
	| "input-and-expectation-changed"
	| "contradiction"
	| "stale-evidence"
	| "missing-evidence"
	| "planned"
	| "passing";

export interface CaseReview {
	ruleId: string;
	operation: string;
	caseName: string;
	kind: CaseReviewKind;
	isDrift: boolean;
	isNewCase?: boolean;
	baselineSource?: string;
	baselineInput?: JsonValue;
	baselineExpected?: JsonValue;
	proposedSource?: string;
	proposedInput?: JsonValue;
	proposedExpected?: JsonValue;
	proposedOutcome?: CaseOutcome;
	proposedSuiteGreen?: boolean;
	contradictsBaseline?: boolean;
	actual?: JsonValue;
	evidenceSource?: string;
	detail?: string;
	staleReasons?: ("spec-revision" | "source-revision")[];
	expectedSpecRevision?: string;
	observedSpecRevision?: string;
	expectedSourceRevision?: string;
	observedSourceRevision?: string;
}

export interface UnchangedCaller {
	symbol: SymbolInfo | null;
	path: string;
	line: number;
	resolution: Resolution;
	via: string;
	fromBaseline?: boolean;
}

export interface OperationReview {
	operation: string;
	title: string;
	bindingStatus: BindingReviewStatus;
	isDrift: boolean;
	entries: ResolvedBindingEntry[];
	/** Targets of `entries` that nobody could look for, because the index of the project skipped their file. */
	skippedTargets: string[];
	removedBaselineTargets: string[];
	cases: CaseReview[];
	unchangedCallers: UnchangedCaller[];
	candidateTests: {
		path: string;
		qualifiedName: string;
		startLine: number;
		resolution: Resolution;
	}[];
}

export interface RuleReview {
	ruleId: string;
	title: string;
	rationale: string;
	status: "unchanged" | "modified" | "added" | "removed";
	rationaleChanged: boolean;
	baselineRationale?: string;
	baselineSource?: string;
	proposedSource?: string;
	hasDrift: boolean;
	operations: OperationReview[];
}

export interface UnmappedEntry {
	symbol: SymbolInfo;
	scopeMatch: string;
}

export interface RemovedBaselineSymbol {
	symbol: SymbolInfo;
	wasBoundOperations: string[];
	wasExported: boolean;
	baselineCallers: UnchangedCaller[];
}

export interface DocPointer {
	path: string;
	reason: "spec" | "bindings" | "changed-doc" | "decision";
}

export interface ChangeReviewCounts {
	driftWarnings: number;
	changedExpectations: number;
	removedBaselineCases: number;
	addedCases: number;
	plannedCases: number;
	missingOrBrokenBindings: number;
	removedBindings: number;
	unmappedEntries: number;
	contradictions: number;
	staleEvidence: number;
	missingEvidence: number;
	passingCases: number;
	unchangedCallers: number;
	candidateTests: number;
	removedBaselineSymbols: number;
}

export interface ChangeReviewReport {
	baselineLabel: string;
	proposedLabel: string;
	/** What was missing to check the code: the counts that need it were not computed. */
	unchecked?: "no-project-index" | "no-changed-files" | "no-baseline-index";
	/** Files that only one of the two indexes has although both revisions have them. */
	notCompared: string[];
	/** Set when the baseline has no spec, so nothing in this report is approved. */
	missingBaseline?: { specFile: string; bindings?: string };
	baselineSpecRevision?: string;
	proposedSpecRevision: string;
	baselineSourceRevision?: string;
	proposedSourceRevision: string;
	proposedSuiteGreen: boolean;
	hasDrift: boolean;
	changedFiles: string[];
	declaredScope: string[];
	counts: ChangeReviewCounts;
	rules: RuleReview[];
	unmappedEntries: UnmappedEntry[];
	removedSymbols: RemovedBaselineSymbol[];
	affected?: AffectedResult;
	unchangedCallers: UnchangedCaller[];
	docs: DocPointer[];
}

interface IndexedSpecCase {
	rule: SpecRule;
	operation: string;
	example: SpecExample;
	caseSource?: string;
	inputSource?: string;
	expectedSource?: string;
	ruleSource?: string;
}

/** How the review writes the path of a project file, for paths that people write. */
export function normalizePath(raw: string): string {
	return raw.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
}

function formatSourceLoc(
	file: string | undefined,
	sourceMap: SourceMap | undefined,
	pointer: string,
): string | undefined {
	if (!file) return undefined;
	const loc = sourceMap?.values.get(pointer) ?? sourceMap?.keys.get(pointer);
	return loc ? `${file}:${loc.line}` : file;
}

function indexSpecCases(
	spec: SpecDocument,
	file?: string,
	sourceMap?: SourceMap,
): {
	rules: Map<string, { rule: SpecRule; source?: string }>;
	cases: Map<string, IndexedSpecCase>;
	opTitles: Map<string, string>;
} {
	const rules = new Map<string, { rule: SpecRule; source?: string }>();
	const cases = new Map<string, IndexedSpecCase>();
	const opTitles = new Map<string, string>();
	for (const op of spec.operations) opTitles.set(op.id, op.title);

	for (let rIdx = 0; rIdx < spec.rules.length; rIdx++) {
		const rule = spec.rules[rIdx];
		if (!rule) continue;
		const rulePtr = childPointer("/rules", rIdx);
		const ruleSource =
			formatSourceLoc(file, sourceMap, childPointer(rulePtr, "id")) ?? formatSourceLoc(file, sourceMap, rulePtr);
		rules.set(rule.id, { rule, source: ruleSource });

		for (let eIdx = 0; eIdx < rule.examples.length; eIdx++) {
			const example = rule.examples[eIdx];
			if (!example) continue;
			const exPtr = childPointer(childPointer(rulePtr, "examples"), eIdx);
			const caseSource =
				formatSourceLoc(file, sourceMap, childPointer(exPtr, "name")) ?? formatSourceLoc(file, sourceMap, exPtr);
			const inputSource = formatSourceLoc(file, sourceMap, childPointer(exPtr, "input")) ?? caseSource;
			const expectedSource = formatSourceLoc(file, sourceMap, childPointer(exPtr, "expected")) ?? caseSource;
			const ops = example.operation ? [example.operation] : rule.operations;

			for (const opId of ops) {
				const key = caseKey(rule.id, opId, example.name);
				cases.set(key, {
					rule,
					operation: opId,
					example,
					caseSource,
					inputSource,
					expectedSource,
					ruleSource,
				});
			}
		}
	}

	return { rules, cases, opTitles };
}

function caseKey(ruleId: string, operation: string, caseName: string): string {
	return `${ruleId}\0${operation}\0${caseName.trim()}`;
}

function isPublicEntrySymbol(sym: SymbolInfo, byId: Map<number, SymbolInfo>): boolean {
	if (sym.kind === "function") return sym.exported;
	if (sym.kind === "method") {
		if (sym.name === "constructor" || sym.name.startsWith("#") || sym.name.startsWith("_")) return false;
		if (/\b(?:private|protected)\b/.test(sym.signature)) return false;
		if (sym.parentId === null) return sym.exported;
		const parent = byId.get(sym.parentId);
		return parent ? parent.exported : false;
	}
	return false;
}

function matchesScope(filePath: string, scopes: string[]): string | undefined {
	const norm = normalizePath(filePath);
	for (const scope of scopes) {
		if (norm === scope || norm.startsWith(`${scope}/`)) return scope;
	}
	return undefined;
}

function isMarkdownDoc(filePath: string): boolean {
	return /\.(?:md|mdx)$/i.test(filePath);
}

/**
 * Compares an explicit baseline revision against a proposed revision over declared operations,
 * reusing #5 (`graph.affected`), #33 (`resolveBindings`) and #34 (`evaluateEvidence`).
 * Read-only: never modifies files, git state, or remote services.
 */
export function reviewChange(input: ChangeReviewInput): ChangeReviewReport {
	const { proposed } = input;
	// Without a project index or a list of changes, comparing the baseline code would give counts that mean nothing.
	const comparable = proposed.graph && input.changedFiles;
	const baseline = comparable ? input.baseline : { ...input.baseline, graph: undefined };
	const depth = input.depth ?? 3;
	const uniquePaths = (paths: string[] = []) => [...new Set(paths.map(normalizePath).filter(Boolean))].sort();
	const changedFiles = uniquePaths(input.changedFiles);
	const changedSet = new Set(changedFiles);
	const notCompared = new Set(uniquePaths(input.notCompared));
	const skippedFiles = new Set(uniquePaths(input.skipped));

	const baselineSpec: SpecDocument = baseline.spec ?? { version: 1, operations: [], rules: [] };
	const proposedSpecRev = computeSpecRevision(proposed.spec);

	const baseIdx = indexSpecCases(baselineSpec, baseline.specFile, baseline.specSourceMap);
	const propIdx = indexSpecCases(proposed.spec, proposed.specFile, proposed.specSourceMap);

	const baseBindingsRes: BindingsResolution = resolveBindings({
		// Bindings can be older than their spec: the proposed operations then say what they bind.
		spec: baseline.spec ?? proposed.spec,
		specFile: baseline.specFile,
		bindings: baseline.bindings,
		bindingsFile: baseline.bindingsFile,
		graph: baseline.graph,
	});
	const propBindingsRes: BindingsResolution = resolveBindings({
		spec: proposed.spec,
		specFile: proposed.specFile,
		bindings: proposed.bindings,
		bindingsFile: proposed.bindingsFile,
		graph: proposed.graph,
	});

	const propEval: EvidenceEvaluation = evaluateEvidence({
		spec: proposed.spec,
		specFile: proposed.specFile,
		sourceRevision: proposed.sourceRevision,
		evidence: proposed.evidence,
		evidenceFile: proposed.evidenceFile,
	});

	const evalByKey = new Map<string, CaseEvaluation>();
	for (const c of propEval.cases) {
		evalByKey.set(caseKey(c.ruleId, c.operation, c.caseName), c);
	}

	const baseRawBindingsByOp = new Map<string, string[]>();
	for (const b of baseline.bindings?.bindings ?? []) {
		const list = baseRawBindingsByOp.get(b.operation) ?? [];
		list.push(b.symbol.trim());
		baseRawBindingsByOp.set(b.operation, list);
	}

	const propOpBindingMap = new Map(propBindingsRes.operations.map((o) => [o.operation.id, o]));
	const baseOpBindingMap = new Map(baseBindingsRes.operations.map((o) => [o.operation.id, o]));

	// Reuses #5 (`graph.affected`) on changed code files present in the proposed graph.
	const changedCodeFiles = changedFiles.filter((f) => !isMarkdownDoc(f) && !/\.(?:ya?ml|json)$/i.test(f));
	const affected =
		proposed.graph && changedCodeFiles.length > 0 ? proposed.graph.affected(changedCodeFiles, { depth }) : undefined;

	// Build global unchanged callers from `affected`.
	const globalUnchangedCallerMap = new Map<string, UnchangedCaller>();
	const addCaller = (map: Map<string, UnchangedCaller>, caller: UnchangedCaller) => {
		const key = `${caller.path}\0${caller.symbol?.qualifiedName ?? "(file)"}\0${caller.line}\0${caller.via}`;
		const existing = map.get(key);
		if (!existing || (existing.resolution !== "exact" && caller.resolution === "exact")) {
			map.set(key, caller);
		}
	};

	if (affected) {
		for (const dep of [...affected.dependents, ...affected.inferredDependents]) {
			if (changedSet.has(dep.symbol.path)) continue;
			addCaller(globalUnchangedCallerMap, {
				symbol: dep.symbol,
				path: dep.symbol.path,
				line: dep.line,
				resolution: dep.resolution,
				via: dep.via.qualifiedName,
			});
		}
	}

	// Determine declared scope for detecting new unmapped entries.
	const scopeSet = new Set<string>();
	if (input.declaredScope && input.declaredScope.length > 0) {
		for (const s of input.declaredScope) {
			const norm = normalizePath(s);
			if (norm) scopeSet.add(norm);
		}
	} else {
		for (const res of [baseBindingsRes, propBindingsRes]) {
			for (const op of res.operations) {
				for (const entry of op.entries) {
					if (entry.symbol) scopeSet.add(entry.symbol.path);
				}
			}
		}
	}
	const declaredScope = [...scopeSet].sort();

	// Collect bound symbols in proposed graph and baseline symbols for new-entry and removed-symbol detection.
	const boundProposedIds = new Set<number>();
	for (const op of propBindingsRes.operations) {
		for (const entry of op.entries) {
			if (entry.status === "bound" && entry.symbol) boundProposedIds.add(entry.symbol.id);
		}
	}
	for (const extra of propBindingsRes.extraBindings) {
		if (extra.status === "bound" && extra.symbol) boundProposedIds.add(extra.symbol.id);
	}

	const baselineSymbolKeys = new Set<string>();
	if (baseline.graph) {
		for (const file of baseline.graph.files()) {
			for (const sym of baseline.graph.fileSymbols(file.path)) {
				baselineSymbolKeys.add(`${sym.path}\0${sym.qualifiedName}`);
			}
		}
	}

	const unmappedEntries: UnmappedEntry[] = [];
	if (proposed.graph && declaredScope.length > 0) {
		for (const file of proposed.graph.files()) {
			const scopeMatch = matchesScope(file.path, declaredScope);
			if (!scopeMatch || notCompared.has(file.path)) continue;
			const syms = proposed.graph.fileSymbols(file.path);
			const byId = new Map(syms.map((s) => [s.id, s]));
			for (const sym of syms) {
				if (boundProposedIds.has(sym.id)) continue;
				if (!isPublicEntrySymbol(sym, byId)) continue;
				const key = `${sym.path}\0${sym.qualifiedName}`;
				const isNew = baseline.graph ? !baselineSymbolKeys.has(key) : changedSet.has(sym.path);
				if (isNew) {
					unmappedEntries.push({ symbol: sym, scopeMatch });
				}
			}
		}
	}

	// Detect removed symbols from baseline (bound symbols, exported symbols, or symbols with unchanged callers).
	const removedSymbols: RemovedBaselineSymbol[] = [];
	if (baseline.graph && proposed.graph) {
		const baseBoundBySymbolId = new Map<number, string[]>();
		for (const op of baseBindingsRes.operations) {
			for (const entry of op.entries) {
				if (entry.status === "bound" && entry.symbol) {
					const list = baseBoundBySymbolId.get(entry.symbol.id) ?? [];
					list.push(op.operation.id);
					baseBoundBySymbolId.set(entry.symbol.id, list);
				}
			}
		}

		const filesToInspect = new Set<string>(changedCodeFiles);
		for (const op of baseBindingsRes.operations) {
			for (const entry of op.entries) {
				if (entry.symbol) filesToInspect.add(entry.symbol.path);
			}
		}

		const proposedSymbolKeys = new Set<string>();
		for (const file of proposed.graph.files()) {
			for (const sym of proposed.graph.fileSymbols(file.path)) {
				proposedSymbolKeys.add(`${sym.path}\0${sym.qualifiedName}`);
			}
		}

		for (const filePath of [...filesToInspect].sort()) {
			if (notCompared.has(filePath)) continue;
			const baseSyms = baseline.graph.fileSymbols(filePath);
			if (baseSyms.length === 0) continue;
			const byId = new Map(baseSyms.map((s) => [s.id, s]));
			for (const sym of baseSyms) {
				if (sym.kind === "test" || sym.kind === "suite" || sym.kind === "hook") continue;
				if (proposedSymbolKeys.has(`${sym.path}\0${sym.qualifiedName}`)) continue;
				const wasBoundOperations = baseBoundBySymbolId.get(sym.id) ?? [];
				const wasExported = isPublicEntrySymbol(sym, byId) || (sym.kind === "class" && sym.exported);
				const baseCallers = baseline.graph
					.callers(sym, 50)
					.filter((edge) => edge.path !== sym.path)
					.map(
						(edge): UnchangedCaller => ({
							symbol: edge.symbol,
							path: edge.path,
							line: edge.line,
							resolution: edge.resolution,
							via: sym.qualifiedName,
							fromBaseline: true,
						}),
					);
				// Private helpers that were neither bound, exported, nor called from another file generate no drift!
				if (wasBoundOperations.length === 0 && !wasExported && baseCallers.length === 0) continue;
				removedSymbols.push({
					symbol: sym,
					wasBoundOperations,
					wasExported,
					baselineCallers: baseCallers,
				});
				for (const caller of baseCallers) {
					if (!changedSet.has(caller.path)) addCaller(globalUnchangedCallerMap, caller);
				}
			}
		}
	}

	// Build rule-and-operation grouped reviews.
	const allRuleIds: string[] = [];
	const seenRuleIds = new Set<string>();
	for (const r of baselineSpec.rules) {
		if (!seenRuleIds.has(r.id)) {
			seenRuleIds.add(r.id);
			allRuleIds.push(r.id);
		}
	}
	for (const r of proposed.spec.rules) {
		if (!seenRuleIds.has(r.id)) {
			seenRuleIds.add(r.id);
			allRuleIds.push(r.id);
		}
	}

	const counts: ChangeReviewCounts = {
		driftWarnings: 0,
		changedExpectations: 0,
		removedBaselineCases: 0,
		addedCases: 0,
		plannedCases: 0,
		missingOrBrokenBindings: 0,
		removedBindings: 0,
		unmappedEntries: unmappedEntries.length,
		contradictions: 0,
		staleEvidence: 0,
		missingEvidence: 0,
		passingCases: 0,
		unchangedCallers: 0,
		candidateTests: 0,
		removedBaselineSymbols: removedSymbols.length,
	};

	const countedBrokenBindingOps = new Set<string>();
	const countedRemovedBindingOps = new Set<string>();
	const ruleReviews: RuleReview[] = [];

	for (const ruleId of allRuleIds) {
		const baseRuleEntry = baseIdx.rules.get(ruleId);
		const propRuleEntry = propIdx.rules.get(ruleId);
		const baseRule = baseRuleEntry?.rule;
		const propRule = propRuleEntry?.rule;

		const ruleStatus: RuleReview["status"] = baseRule && propRule ? "unchanged" : propRule ? "added" : "removed";
		const rationaleChanged = Boolean(baseRule && propRule && baseRule.rationale.trim() !== propRule.rationale.trim());

		const opIds: string[] = [];
		const seenOps = new Set<string>();
		for (const opId of baseRule?.operations ?? []) {
			if (!seenOps.has(opId)) {
				seenOps.add(opId);
				opIds.push(opId);
			}
		}
		for (const opId of propRule?.operations ?? []) {
			if (!seenOps.has(opId)) {
				seenOps.add(opId);
				opIds.push(opId);
			}
		}

		const operationReviews: OperationReview[] = [];
		let ruleHasDrift = ruleStatus === "removed" || rationaleChanged;

		for (const opId of opIds) {
			const propBinding = propOpBindingMap.get(opId);
			const baseBinding = baseOpBindingMap.get(opId);
			const baseRawTargets = baseRawBindingsByOp.get(opId) ?? [];
			const baselineHadBinding = baseRawTargets.length > 0;

			const skipped = (propBinding?.entries ?? []).filter(
				(e) => e.status === "missing" && skippedFiles.has(splitPathQualifiedSymbol(e.target)?.path ?? ""),
			);
			const broken = (propBinding?.entries ?? []).filter((e) => e.status !== "bound" && !skipped.includes(e));

			let bindingStatus: BindingReviewStatus;
			let removedBaselineTargets: string[] = [];
			if (!propRule?.operations.includes(opId)) {
				bindingStatus = baselineHadBinding ? "removed-binding" : "planned";
				removedBaselineTargets = baseRawTargets;
			} else if (!propBinding || propBinding.status === "unbound") {
				if (baselineHadBinding) {
					bindingStatus = "removed-binding";
					removedBaselineTargets = baseRawTargets;
				} else {
					bindingStatus = "planned";
				}
			} else if (!proposed.graph) {
				bindingStatus = "unresolved-binding";
			} else if (broken.length > 0) {
				bindingStatus = broken.some((e) => e.status === "missing") ? "missing-binding" : "ambiguous-binding";
			} else if (skipped.length > 0) {
				bindingStatus = "unresolved-binding";
			} else {
				bindingStatus = "bound";
			}

			const bindingIsDrift =
				bindingStatus === "missing-binding" ||
				bindingStatus === "ambiguous-binding" ||
				bindingStatus === "removed-binding";

			if (bindingStatus === "missing-binding" || bindingStatus === "ambiguous-binding") {
				if (!countedBrokenBindingOps.has(opId)) {
					countedBrokenBindingOps.add(opId);
					counts.missingOrBrokenBindings++;
				}
			} else if (bindingStatus === "removed-binding") {
				if (!countedRemovedBindingOps.has(opId)) {
					countedRemovedBindingOps.add(opId);
					counts.removedBindings++;
				}
			}

			// Collect all case names for (ruleId, opId) across baseline and proposed.
			const caseOrder: string[] = [];
			const seenCases = new Set<string>();
			const pushCaseName = (name: string) => {
				const norm = name.trim();
				if (!seenCases.has(norm)) {
					seenCases.add(norm);
					caseOrder.push(name);
				}
			};
			for (const ex of baseRule?.examples ?? []) {
				const ops = ex.operation ? [ex.operation] : (baseRule?.operations ?? []);
				if (ops.includes(opId)) pushCaseName(ex.name);
			}
			for (const ex of propRule?.examples ?? []) {
				const ops = ex.operation ? [ex.operation] : (propRule?.operations ?? []);
				if (ops.includes(opId)) pushCaseName(ex.name);
			}

			const caseReviews: CaseReview[] = [];
			let opHasDrift = bindingIsDrift;

			for (const caseName of caseOrder) {
				const key = caseKey(ruleId, opId, caseName);
				const baseCase = baseIdx.cases.get(key);
				const propCase = propIdx.cases.get(key);
				const ev = evalByKey.get(key);

				if (baseCase && !propCase) {
					// Removed baseline case — always drift even when proposed suite is green!
					counts.removedBaselineCases++;
					opHasDrift = true;
					caseReviews.push({
						ruleId,
						operation: opId,
						caseName,
						kind: "removed-baseline-case",
						isDrift: true,
						baselineSource: baseCase.expectedSource ?? baseCase.caseSource,
						baselineInput: baseCase.example.input,
						baselineExpected: baseCase.example.expected,
						proposedSuiteGreen: propEval.passed,
						detail: propEval.passed
							? "baseline case removed while proposed suite passes; review whether this decision should be reversed"
							: "baseline case removed from proposed spec",
					});
					continue;
				}

				if (baseCase && propCase) {
					const inputChanged = canonicalJson(baseCase.example.input) !== canonicalJson(propCase.example.input);
					const expectedChanged = canonicalJson(baseCase.example.expected) !== canonicalJson(propCase.example.expected);

					if (inputChanged || expectedChanged) {
						counts.changedExpectations++;
						opHasDrift = true;
						const kind: CaseReviewKind =
							inputChanged && expectedChanged
								? "input-and-expectation-changed"
								: expectedChanged
									? "expectation-changed"
									: "input-changed";
						const contradictsBaseline =
							ev?.actual !== undefined && canonicalJson(ev.actual) !== canonicalJson(baseCase.example.expected);
						caseReviews.push({
							ruleId,
							operation: opId,
							caseName,
							kind,
							isDrift: true,
							baselineSource: expectedChanged
								? (baseCase.expectedSource ?? baseCase.caseSource)
								: (baseCase.inputSource ?? baseCase.caseSource),
							baselineInput: baseCase.example.input,
							baselineExpected: baseCase.example.expected,
							proposedSource: expectedChanged
								? (propCase.expectedSource ?? propCase.caseSource)
								: (propCase.inputSource ?? propCase.caseSource),
							proposedInput: propCase.example.input,
							proposedExpected: propCase.example.expected,
							proposedOutcome: ev?.outcome,
							proposedSuiteGreen: propEval.passed,
							contradictsBaseline,
							actual: ev?.actual,
							evidenceSource: ev?.source,
							staleReasons: ev?.staleReasons,
							expectedSpecRevision: ev?.specRevision,
							observedSpecRevision: ev?.observedSpecRevision,
							expectedSourceRevision: ev?.sourceRevision,
							observedSourceRevision: ev?.observedSourceRevision,
							detail:
								ev?.outcome === "pass" && contradictsBaseline
									? "proposed suite passes against the changed expectation, contradicting the approved baseline"
									: ev?.message,
						});
						continue;
					}
				}

				// Case exists in proposed (either unchanged from baseline, or newly added).
				const isNewCase = !baseCase && Boolean(propCase);
				if (isNewCase) counts.addedCases++;

				if (bindingStatus === "planned" && (!ev || ev.outcome === "missing")) {
					counts.plannedCases++;
					caseReviews.push({
						ruleId,
						operation: opId,
						caseName,
						kind: "planned",
						isDrift: false,
						isNewCase,
						proposedSource: propCase?.expectedSource ?? propCase?.caseSource,
						proposedInput: propCase?.example.input,
						proposedExpected: propCase?.example.expected,
						proposedOutcome: "missing",
						detail: "planned work (unbound operation, no implementation evidence yet)",
					});
					continue;
				}

				const outcome = ev?.outcome ?? "missing";
				if (outcome === "pass") {
					counts.passingCases++;
					caseReviews.push({
						ruleId,
						operation: opId,
						caseName,
						kind: "passing",
						isDrift: false,
						isNewCase,
						baselineSource: baseCase?.expectedSource ?? baseCase?.caseSource,
						proposedSource: propCase?.expectedSource ?? propCase?.caseSource,
						proposedInput: propCase?.example.input,
						proposedExpected: propCase?.example.expected,
						proposedOutcome: "pass",
						actual: ev?.actual,
						evidenceSource: ev?.source,
					});
				} else if (outcome === "mismatch") {
					counts.contradictions++;
					opHasDrift = true;
					caseReviews.push({
						ruleId,
						operation: opId,
						caseName,
						kind: "contradiction",
						isDrift: true,
						isNewCase,
						baselineSource: baseCase?.expectedSource ?? baseCase?.caseSource,
						proposedSource: propCase?.expectedSource ?? propCase?.caseSource,
						proposedInput: propCase?.example.input,
						proposedExpected: propCase?.example.expected,
						proposedOutcome: "mismatch",
						actual: ev?.actual,
						evidenceSource: ev?.source,
						detail: ev?.message,
					});
				} else if (outcome === "stale") {
					counts.staleEvidence++;
					opHasDrift = true;
					caseReviews.push({
						ruleId,
						operation: opId,
						caseName,
						kind: "stale-evidence",
						isDrift: true,
						isNewCase,
						baselineSource: baseCase?.expectedSource ?? baseCase?.caseSource,
						proposedSource: propCase?.expectedSource ?? propCase?.caseSource,
						proposedInput: propCase?.example.input,
						proposedExpected: propCase?.example.expected,
						proposedOutcome: "stale",
						actual: ev?.actual,
						evidenceSource: ev?.source,
						staleReasons: ev?.staleReasons,
						expectedSpecRevision: ev?.specRevision,
						observedSpecRevision: ev?.observedSpecRevision,
						expectedSourceRevision: ev?.sourceRevision,
						observedSourceRevision: ev?.observedSourceRevision,
						detail: ev?.message,
					});
				} else {
					counts.missingEvidence++;
					opHasDrift = true;
					caseReviews.push({
						ruleId,
						operation: opId,
						caseName,
						kind: "missing-evidence",
						isDrift: true,
						isNewCase,
						baselineSource: baseCase?.expectedSource ?? baseCase?.caseSource,
						proposedSource: propCase?.expectedSource ?? propCase?.caseSource,
						proposedInput: propCase?.example.input,
						proposedExpected: propCase?.example.expected,
						proposedOutcome: outcome,
						evidenceSource: ev?.source,
						detail: ev?.message,
					});
				}
			}

			// Collect affected unchanged callers and candidate tests for this operation's bound entry point(s).
			const opCallerMap = new Map<string, UnchangedCaller>();
			const opTests: OperationReview["candidateTests"] = [];
			const seenOpTests = new Set<string>();

			const entrySymbols = (propBinding?.entries ?? [])
				.map((e) => e.symbol)
				.filter((s): s is SymbolInfo => s !== undefined);

			if (proposed.graph && entrySymbols.length > 0) {
				for (const sym of entrySymbols) {
					const symTouched = changedSet.has(sym.path) || opHasDrift;
					if (symTouched) {
						for (const edge of proposed.graph.callers(sym, 50)) {
							if (changedSet.has(edge.path)) continue;
							if (
								edge.symbol &&
								(edge.symbol.kind === "test" || edge.symbol.kind === "hook" || edge.symbol.kind === "suite")
							) {
								continue;
							}
							const caller: UnchangedCaller = {
								symbol: edge.symbol,
								path: edge.path,
								line: edge.line,
								resolution: edge.resolution,
								via: sym.qualifiedName,
							};
							addCaller(opCallerMap, caller);
							addCaller(globalUnchangedCallerMap, caller);
						}
					}
					const testImpact = proposed.graph.testImpact(sym, depth);
					for (const t of testImpact.tests) {
						const tKey = `${t.test.path}\0${t.test.qualifiedName}\0${t.test.startLine}`;
						if (seenOpTests.has(tKey)) continue;
						seenOpTests.add(tKey);
						opTests.push({
							path: t.test.path,
							qualifiedName: t.test.qualifiedName,
							startLine: t.test.startLine,
							resolution: t.resolution,
						});
					}
				}
			}

			// If the operation's baseline symbol was removed, attach its baseline callers too!
			if (
				baseline.graph &&
				baseBinding &&
				(bindingStatus === "missing-binding" || bindingStatus === "removed-binding")
			) {
				for (const entry of baseBinding.entries) {
					if (!entry.symbol) continue;
					for (const edge of baseline.graph.callers(entry.symbol, 50)) {
						if (changedSet.has(edge.path)) continue;
						const caller: UnchangedCaller = {
							symbol: edge.symbol,
							path: edge.path,
							line: edge.line,
							resolution: edge.resolution,
							via: entry.symbol.qualifiedName,
							fromBaseline: true,
						};
						addCaller(opCallerMap, caller);
						addCaller(globalUnchangedCallerMap, caller);
					}
				}
			}

			if (opHasDrift) ruleHasDrift = true;
			operationReviews.push({
				operation: opId,
				title: propIdx.opTitles.get(opId) ?? baseIdx.opTitles.get(opId) ?? opId,
				bindingStatus,
				isDrift: opHasDrift,
				entries: propBinding?.entries ?? [],
				skippedTargets: skipped.map((e) => e.target),
				removedBaselineTargets,
				cases: caseReviews,
				unchangedCallers: [...opCallerMap.values()],
				candidateTests: opTests,
			});
		}

		const finalStatus: RuleReview["status"] =
			ruleStatus === "unchanged" &&
			(rationaleChanged ||
				operationReviews.some((o) =>
					o.cases.some(
						(c) =>
							c.kind === "removed-baseline-case" ||
							c.kind === "expectation-changed" ||
							c.kind === "input-changed" ||
							c.kind === "input-and-expectation-changed" ||
							c.isNewCase,
					),
				))
				? "modified"
				: ruleStatus;

		ruleReviews.push({
			ruleId,
			title: propRule?.title ?? baseRule?.title ?? ruleId,
			rationale: propRule?.rationale ?? baseRule?.rationale ?? "",
			status: finalStatus,
			rationaleChanged,
			baselineRationale: rationaleChanged ? baseRule?.rationale : undefined,
			baselineSource: baseRuleEntry?.source,
			proposedSource: propRuleEntry?.source,
			hasDrift: ruleHasDrift,
			operations: operationReviews,
		});
	}

	// Sort rules so drifted rules always appear first under tight token budgets.
	ruleReviews.sort((a, b) => Number(b.hasDrift) - Number(a.hasDrift));

	const unchangedCallers = [...globalUnchangedCallerMap.values()].sort(
		(a, b) => a.path.localeCompare(b.path) || a.line - b.line,
	);
	counts.unchangedCallers = unchangedCallers.length;

	const candidateTestKeys = new Set<string>();
	for (const r of ruleReviews) {
		for (const op of r.operations) {
			for (const t of op.candidateTests) candidateTestKeys.add(`${t.path}\0${t.qualifiedName}\0${t.startLine}`);
		}
	}
	if (affected) {
		for (const t of [...affected.tests, ...affected.inferredTests]) {
			candidateTestKeys.add(`${t.test.path}\0${t.test.qualifiedName}\0${t.test.startLine}`);
		}
	}
	counts.candidateTests = candidateTestKeys.size;

	counts.driftWarnings =
		counts.changedExpectations +
		counts.removedBaselineCases +
		counts.missingOrBrokenBindings +
		counts.removedBindings +
		counts.unmappedEntries +
		counts.contradictions +
		counts.staleEvidence +
		counts.missingEvidence +
		counts.removedBaselineSymbols +
		ruleReviews.filter((r) => r.rationaleChanged).length;

	const hasDrift = counts.driftWarnings > 0;

	// Build relevant docs and decision pointers without turning untouched Markdown files into drift warnings.
	const docs: DocPointer[] = [];
	const seenDocs = new Set<string>();
	const addDoc = (path: string | undefined, reason: DocPointer["reason"]) => {
		if (!path) return;
		const norm = normalizePath(path);
		if (!norm || seenDocs.has(norm)) return;
		seenDocs.add(norm);
		docs.push({ path: norm, reason });
	};
	addDoc(proposed.specFile, "spec");
	addDoc(proposed.bindingsFile, "bindings");
	for (const docPath of input.docs ?? []) {
		addDoc(docPath, "decision");
	}
	for (const changed of changedFiles) {
		if (isMarkdownDoc(changed)) {
			addDoc(changed, /decision/i.test(changed) ? "decision" : "changed-doc");
		}
	}

	return {
		baselineLabel: baseline.label ?? baseline.specFile ?? "baseline",
		proposedLabel: proposed.label ?? proposed.specFile ?? "proposed",
		unchecked: !proposed.graph
			? "no-project-index"
			: !input.changedFiles
				? "no-changed-files"
				: baseline.graph
					? undefined
					: "no-baseline-index",
		notCompared: [...notCompared],
		missingBaseline: baseline.spec
			? undefined
			: {
					specFile: baseline.specFile ?? "baseline",
					bindings: baseline.bindings
						? `${baseline.bindingsFile ?? "given"}, without a spec`
						: proposed.bindings && "none, every binding is new",
				},
		baselineSpecRevision: baseline.spec && computeSpecRevision(baseline.spec),
		proposedSpecRevision: proposedSpecRev,
		baselineSourceRevision: baseline.sourceRevision,
		proposedSourceRevision: proposed.sourceRevision,
		proposedSuiteGreen: propEval.passed,
		hasDrift,
		changedFiles,
		declaredScope,
		counts,
		rules: ruleReviews,
		unmappedEntries,
		removedSymbols,
		affected,
		unchangedCallers,
		docs,
	};
}

const NOT_CHECKED: Record<NonNullable<ChangeReviewReport["unchecked"]>, string> = {
	"no-project-index": "CODE NOT CHECKED (no project index)",
	"no-changed-files": "CHANGED AND REMOVED CODE NOT CHECKED (changed files unknown)",
	"no-baseline-index": "REMOVED CODE NOT CHECKED (no baseline index)",
};

function formatImpact({ counts: c, unchecked }: ChangeReviewReport): string {
	if (unchecked === "no-project-index") {
		return "not computed, the project has no index; run `astrograph init` in the project directory";
	}
	if (unchecked === "no-changed-files") {
		return `bound operations only, ${c.unchangedCallers} caller(s) of those with drift · ${c.candidateTests} candidate test(s); pass --base or --base-dir for the rest`;
	}
	const removed = unchecked
		? "removed symbols and their callers not computed (needs --base, or an index in --base-dir)"
		: `${c.removedBaselineSymbols} removed baseline symbol(s)`;
	return `${c.unchangedCallers} unchanged caller(s) · ${c.candidateTests} candidate test(s) · ${removed}`;
}

function boundedJson(value: JsonValue, maxChars = 180): string {
	const raw = canonicalJson(value);
	return raw.length <= maxChars ? raw : `${raw.slice(0, maxChars - 1)}…`;
}

/**
 * Renders a local, bounded change review report grouped by rule and operation.
 * Fits within `maxTokens` using `Out` and explicitly announces any omitted items.
 */
export function formatChangeReview(report: ChangeReviewReport, maxTokens = 3000): string {
	const c = report.counts;
	const missing = report.missingBaseline;
	const warnings = `(${c.driftWarnings} warning${c.driftWarnings === 1 ? "" : "s"})`;
	const { unchecked, notCompared } = report;
	const notChecked = unchecked
		? NOT_CHECKED[unchecked]
		: notCompared.length > 0 && `${notCompared.length} FILE${notCompared.length === 1 ? "" : "S"} NOT COMPARED`;
	const found = missing
		? `NO APPROVED BASELINE, ${c.addedCases} new case${c.addedCases === 1 ? "" : "s"}${report.hasDrift ? ` ${warnings}` : ""}`
		: report.hasDrift
			? `DRIFT DETECTED ${warnings}`
			: undefined;
	// Without drift, what was not checked goes first: nobody should read "no drift" and stop there.
	const verdict = notChecked
		? found
			? `${found}, ${notChecked}`
			: `${notChecked}, no drift in what was checked`
		: (found ?? "NO DRIFT DETECTED");
	const unresolved =
		(unchecked || c.missingOrBrokenBindings === 0) &&
		report.rules.some((r) => r.operations.some((o) => o.bindingStatus === "unresolved-binding"));
	const broken = unresolved ? "broken bindings not computed" : `${c.missingOrBrokenBindings} broken`;
	const unmapped =
		unchecked === "no-project-index" || unchecked === "no-changed-files"
			? "unmapped entries not computed"
			: `${c.unmappedEntries} unmapped entry(ies)${unchecked ? " in changed files" : ""}`;

	const out = new Out(maxTokens).add(`Change review: ${report.baselineLabel} → ${report.proposedLabel} — ${verdict}`);
	if (missing) {
		out.add(
			`  no spec at ${missing.specFile}: every rule and case below is proposed, none is approved. If the spec is not new, check that path.`,
		);
		if (missing.bindings) out.add(`  baseline bindings: ${missing.bindings}`);
	}
	if (notCompared.length > 0) {
		const more = notCompared.length > 5 ? ` and ${notCompared.length - 5} more, listed at the end` : "";
		out.add(
			`  not compared: ${notCompared.slice(0, 5).join(", ")}${more} (skipped in one revision, for example by maxFileSize, .gitignore or a link out of the project; their symbols count neither as removed nor as new)`,
		);
	}
	out.add(
		`  spec drift: ${c.changedExpectations} changed · ${c.removedBaselineCases} removed baseline · ${c.addedCases} added · ${c.plannedCases} planned`,
		`  bindings & scope: ${broken} · ${c.removedBindings} removed · ${unmapped}`,
		`  evidence: ${c.contradictions} contradiction(s) · ${c.staleEvidence} stale · ${c.missingEvidence} missing · ${c.passingCases} passing${missing ? " on proposed expectations" : ""} (proposed suite: ${report.proposedSuiteGreen ? "green" : "not green"})`,
		`  impact: ${formatImpact(report)}`,
	);

	// Collect renderable blocks in priority order (drifted rules first, then unmapped entries, removed symbols, impact & docs).
	const blocks: string[] = [];

	for (const rule of report.rules) {
		const lines: string[] = [];
		const statusLabel = rule.hasDrift ? `${rule.status}, drift` : rule.status;
		lines.push("");
		lines.push(`rule ${rule.ruleId} — ${rule.title} [${statusLabel}]`);
		const sourceRef = rule.proposedSource ?? rule.baselineSource;
		if (sourceRef) lines.push(`  ${missing ? "proposed" : "decision"} source: ${sourceRef}`);
		const rationaleLine = rule.rationale.trim().split("\n")[0] ?? "";
		if (rationaleLine) lines.push(`  rationale: ${rationaleLine}`);
		if (rule.rationaleChanged) {
			lines.push(`  [rationale-changed] baseline: ${(rule.baselineRationale ?? "").trim().split("\n")[0] ?? ""}`);
		}

		for (const op of rule.operations) {
			lines.push(`  operation ${op.operation} [${op.bindingStatus}] — ${op.title}`);
			if (op.bindingStatus === "bound") {
				for (const entry of op.entries) {
					if (entry.symbol) {
						lines.push(
							`    entry: ${entry.symbol.path}:${entry.symbol.qualifiedName} (${entry.symbol.path}:${entry.symbol.startLine})`,
						);
					}
				}
			} else if (op.bindingStatus === "removed-binding") {
				lines.push(`    [removed-binding] previously bound to: ${op.removedBaselineTargets.join(", ")}`);
			} else if (op.bindingStatus !== "planned") {
				for (const entry of op.entries) {
					if (entry.status !== "bound") {
						const skipped = op.skippedTargets.includes(entry.target);
						const status =
							skipped || op.bindingStatus === "unresolved-binding" ? "unresolved-binding" : `${entry.status}-binding`;
						const reason = skipped ? "its file was not compared" : entry.reason;
						lines.push(`    [${status}] ${entry.target}${reason ? ` — ${reason}` : ""}`);
						for (const cand of entry.candidates.slice(0, 3)) {
							lines.push(`      candidate: ${cand.path}:${cand.qualifiedName} (${cand.path}:${cand.startLine})`);
						}
					}
				}
			} else {
				lines.push("    binding: unbound (planned work)");
			}

			for (const item of op.cases) {
				lines.push(...formatCaseReviewLines(item, missing !== undefined));
			}

			if (op.unchangedCallers.length > 0) {
				lines.push("    affected unchanged callers:");
				for (const caller of op.unchangedCallers.slice(0, 8)) {
					const tag = caller.resolution !== "exact" ? " [inferred]" : "";
					const who = caller.symbol ? caller.symbol.qualifiedName : "(file level)";
					const baseTag = caller.fromBaseline ? " (baseline)" : "";
					lines.push(`      - ${caller.path}:${caller.line} ${who}${tag}${baseTag} -> ${caller.via}`);
				}
				if (op.unchangedCallers.length > 8) {
					lines.push(`      … ${op.unchangedCallers.length - 8} more unchanged caller(s)`);
				}
			}

			if (op.candidateTests.length > 0) {
				lines.push("    relevant tests:");
				for (const t of op.candidateTests.slice(0, 6)) {
					const tag = t.resolution !== "exact" ? " [inferred]" : "";
					lines.push(`      - ${t.path}:${t.startLine} ${t.qualifiedName}${tag}`);
				}
				if (op.candidateTests.length > 6) {
					lines.push(`      … ${op.candidateTests.length - 6} more candidate test(s)`);
				}
			}
		}

		blocks.push(lines.join("\n"));
	}

	if (report.unmappedEntries.length > 0) {
		const which = unchecked ? "unmapped entries in changed files, new or not" : "new unmapped entries";
		const lines = ["", `Declared scope — ${which} (review whether any rule applies):`];
		for (const u of report.unmappedEntries) {
			lines.push(
				`  [unmapped-entry] ${u.symbol.path}:${u.symbol.qualifiedName} (${u.symbol.kind}, ${u.symbol.path}:${u.symbol.startLine}; scope: ${u.scopeMatch})`,
			);
		}
		blocks.push(lines.join("\n"));
	}

	if (report.removedSymbols.length > 0) {
		const lines = ["", "Removed symbols from baseline:"];
		for (const rem of report.removedSymbols) {
			const boundNote = rem.wasBoundOperations.length > 0 ? ` [was bound: ${rem.wasBoundOperations.join(", ")}]` : "";
			lines.push(
				`  [removed-symbol] ${rem.symbol.path}:${rem.symbol.qualifiedName} (${rem.symbol.kind}, ${rem.symbol.path}:${rem.symbol.startLine})${boundNote}`,
			);
			for (const caller of rem.baselineCallers.slice(0, 5)) {
				const tag = caller.resolution !== "exact" ? " [inferred]" : "";
				const who = caller.symbol ? caller.symbol.qualifiedName : "(file level)";
				lines.push(`    baseline caller: ${caller.path}:${caller.line} ${who}${tag}`);
			}
		}
		blocks.push(lines.join("\n"));
	}

	// Global affected unchanged callers & tests/setup/fallbacks from #5.
	if (report.unchangedCallers.length > 0 || (report.affected && hasAffectedExtras(report.affected))) {
		const lines = ["", "Affected unchanged callers & test signals:"];
		for (const caller of report.unchangedCallers.slice(0, 12)) {
			const tag = caller.resolution !== "exact" ? " [inferred]" : "";
			const who = caller.symbol ? caller.symbol.qualifiedName : "(file level)";
			lines.push(`  caller: ${caller.path}:${caller.line} ${who}${tag} -> ${caller.via}`);
		}
		if (report.unchangedCallers.length > 12) {
			lines.push(`  … ${report.unchangedCallers.length - 12} more unchanged caller(s)`);
		}
		if (report.affected) {
			for (const t of [...report.affected.tests, ...report.affected.inferredTests].slice(0, 10)) {
				const tag = t.resolution !== "exact" ? " [inferred]" : "";
				lines.push(`  test: ${t.test.path}:${t.test.startLine} ${t.test.qualifiedName}${tag}`);
			}
			for (const s of report.affected.sharedSetup.slice(0, 5)) {
				const tag = s.resolution !== "exact" ? " [inferred]" : "";
				const who = s.hook ? s.hook.qualifiedName : "(file-level setup)";
				lines.push(`  shared setup: ${s.path}:${s.line} ${who}${tag} (${s.candidateTests.length} candidate test(s))`);
			}
			for (const f of report.affected.fallbacks.slice(0, 5)) {
				const tag = f.resolution !== "exact" ? " [inferred]" : "";
				lines.push(
					`  fallback: ${f.fallback.path}:${f.fallback.startLine} ${f.fallback.reason} (${f.fallback.runner})${tag}`,
				);
			}
		}
		blocks.push(lines.join("\n"));
	}

	if (report.docs.length > 0) {
		const lines = ["", "Relevant docs & decisions:"];
		for (const d of report.docs) {
			lines.push(`  - ${d.path} (${d.reason})`);
		}
		blocks.push(lines.join("\n"));
	}

	if (notCompared.length > 5) {
		blocks.push(["", "Files not compared:", ...notCompared.map((path) => `  - ${path}`)].join("\n"));
	}

	let omitted = 0;
	for (let i = 0; i < blocks.length; i++) {
		if (!out.fit(blocks[i] as string)) {
			omitted = blocks.length - i;
			break;
		}
	}

	if (omitted > 0) {
		out.add(`… ${omitted} section(s) omitted (budget reached; raise --max-tokens to inspect the rest)`);
	}
	out.fit("\nLocal read-only review report; static paths do not prove runtime coverage.");
	return out.toString();
}

function hasAffectedExtras(affected: AffectedResult): boolean {
	return (
		affected.tests.length > 0 ||
		affected.inferredTests.length > 0 ||
		affected.sharedSetup.length > 0 ||
		affected.fallbacks.length > 0
	);
}

function formatCaseReviewLines(item: CaseReview, noBaseline: boolean): string[] {
	const newTag = item.isNewCase ? " (new)" : "";
	const kind = noBaseline && item.kind === "passing" ? "passing on a proposed expectation" : item.kind;
	const lines = [`    • [${kind}] ${item.caseName}${newTag}`];

	if (item.kind === "removed-baseline-case") {
		if (item.baselineSource) lines.push(`      baseline source:   ${item.baselineSource}`);
		if (item.baselineInput !== undefined) lines.push(`      baseline input:    ${boundedJson(item.baselineInput)}`);
		if (item.baselineExpected !== undefined) {
			lines.push(`      baseline expected: ${boundedJson(item.baselineExpected)}`);
		}
		if (item.detail) lines.push(`      note: ${item.detail}`);
		return lines;
	}

	if (
		item.kind === "expectation-changed" ||
		item.kind === "input-changed" ||
		item.kind === "input-and-expectation-changed"
	) {
		const baseLoc = item.baselineSource ? ` (${item.baselineSource})` : "";
		const propLoc = item.proposedSource ? ` (${item.proposedSource})` : "";
		if (item.kind !== "expectation-changed") {
			if (item.baselineInput !== undefined)
				lines.push(`      baseline input${baseLoc}:    ${boundedJson(item.baselineInput)}`);
			if (item.proposedInput !== undefined)
				lines.push(`      proposed input${propLoc}:    ${boundedJson(item.proposedInput)}`);
		}
		if (item.kind !== "input-changed") {
			if (item.baselineExpected !== undefined) {
				lines.push(`      baseline expected${baseLoc}: ${boundedJson(item.baselineExpected)}`);
			}
			if (item.proposedExpected !== undefined) {
				lines.push(`      proposed expected${propLoc}: ${boundedJson(item.proposedExpected)}`);
			}
		}
		if (item.proposedOutcome) {
			const greenNote =
				item.contradictsBaseline && item.proposedOutcome === "pass"
					? " (proposed suite green; contradicts baseline)"
					: "";
			lines.push(`      proposed evidence: ${item.proposedOutcome}${greenNote}`);
		}
		if (item.actual !== undefined) lines.push(`      observed actual:   ${boundedJson(item.actual)}`);
		if (item.evidenceSource) lines.push(`      evidence source:   ${item.evidenceSource}`);
		return lines;
	}

	if (item.kind === "contradiction") {
		if (item.proposedExpected !== undefined) lines.push(`      expected: ${boundedJson(item.proposedExpected)}`);
		if (item.actual !== undefined) lines.push(`      actual:   ${boundedJson(item.actual)}`);
		if (item.evidenceSource) lines.push(`      source:   ${item.evidenceSource}`);
		return lines;
	}

	if (item.kind === "stale-evidence") {
		if (item.staleReasons?.includes("spec-revision")) {
			lines.push(`      spec revision:   current=${item.expectedSpecRevision} observed=${item.observedSpecRevision}`);
		}
		if (item.staleReasons?.includes("source-revision")) {
			lines.push(
				`      source revision: current=${item.expectedSourceRevision} observed=${item.observedSourceRevision}`,
			);
		}
		if (item.evidenceSource) lines.push(`      source: ${item.evidenceSource}`);
		return lines;
	}

	if (item.kind === "missing-evidence" || item.kind === "planned") {
		if (item.detail) lines.push(`      detail: ${item.detail}`);
		return lines;
	}

	return lines;
}

const DIR_DIFF_EXCLUDES = new Set([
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

function walkFilesMap(root: string): Map<string, Buffer> {
	const files = new Map<string, Buffer>();
	const visit = (dir: string) => {
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of entries) {
			if (DIR_DIFF_EXCLUDES.has(name)) continue;
			const abs = join(dir, name);
			let st: ReturnType<typeof lstatSync>;
			try {
				st = lstatSync(abs);
			} catch {
				continue;
			}
			if (st.isDirectory()) visit(abs);
			else if (st.isFile()) {
				files.set(relative(root, abs).replace(/\\/g, "/"), readFileSync(abs));
			}
		}
	};
	visit(root);
	return files;
}

/** Computes sorted relative paths that were added, modified, or deleted between two local revision directories. */
export function diffDirectoryFiles(baseDir: string, proposedDir: string): string[] {
	const baseFiles = walkFilesMap(resolve(baseDir));
	const propFiles = walkFilesMap(resolve(proposedDir));
	const allPaths = new Set([...baseFiles.keys(), ...propFiles.keys()]);
	const changed: string[] = [];
	for (const rel of allPaths) {
		const a = baseFiles.get(rel);
		const b = propFiles.get(rel);
		if (!a || !b || Buffer.compare(a, b) !== 0) changed.push(rel);
	}
	return changed.sort();
}

/** The baseline cannot be used: it does not exist, cannot be read, or has something else at that path. */
export class ReviewBaselineError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ReviewBaselineError";
	}
}

function runGit(cwd: string, args: string[], env = process.env): string {
	const res = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
	if (res.exitCode !== 0) throw new ReviewBaselineError(res.stderr.toString("utf8").trim());
	return res.stdout.toString("utf8");
}

/**
 * Git, for a command that writes the index in `indexFile`. Without these options it could also run a hook, start a
 * daemon or leave a file in the Git folder.
 */
function runGitOnIndex(cwd: string, indexFile: string, args: string[]): string {
	const options = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "core.splitIndex=false"];
	return runGit(cwd, ["--no-optional-locks", ...options.flatMap((option) => ["-c", option]), ...args], {
		...process.env,
		GIT_INDEX_FILE: indexFile,
	});
}

/**
 * Read-only git helper: lists files changed between `baseRef` and the current working tree (never switches branches).
 * A moved file counts under both names. Names are relative to `projectDir`, which may be a subdirectory of the repository; changes outside it are left out.
 */
export function listGitChangedFiles(projectDir: string, baseRef: string): string[] {
	const root = resolve(projectDir);
	const names: string[] = [];
	const temp = mkdtempSync(join(tmpdir(), "astrograph-review-index-"));
	try {
		// `git diff` refreshes the index whatever the options, so it gets a copy.
		const index = resolve(realpathSync(root), runGit(root, ["rev-parse", "--git-path", "index"]).replace(/\n$/, ""));
		const copy = join(temp, "index");
		// Git compares the time of its index with that of each file to know which ones it has to read. It is taken
		// before the copy: if Git writes the index in between, an older time only makes it read more.
		const time = statSync(index, { throwIfNoEntry: false });
		if (time) {
			copyFileSync(index, copy);
			utimesSync(copy, time.atime, time.mtime);
		}
		const diff = ["diff", "--name-only", "--no-renames", "--relative", "-z", "--end-of-options", baseRef, "--"];
		const untracked = ["ls-files", "--others", "--exclude-standard", "-z"];
		for (const args of [diff, untracked]) names.push(...runGitOnIndex(root, copy, args).split("\0"));
	} catch (error) {
		throw new ReviewBaselineError(`git diff against "${baseRef}" failed: ${(error as Error).message}`);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
	return [...new Set(names)].filter((p) => p && p !== INDEX_DIR && !p.startsWith(`${INDEX_DIR}/`)).sort();
}

const GIT_KINDS: Record<string, string> = {
	"040000": "a folder",
	"120000": "a symbolic link",
	"160000": "a submodule",
};

/**
 * Read-only git helper: reads a single file of the project from `baseRef`. `path` is its name from the repository
 * root. `content` is missing only when the ref is valid and has nothing at that path: every folder is listed from the
 * root down, so anything that hides the file (a link, a submodule, a damaged object) is an error instead.
 */
export function readGitFileAtRef(
	projectDir: string,
	baseRef: string,
	relPath: string,
): { path: string; content?: string } {
	const cwd = realpathSync(projectDir);
	let object = resolveGitCommit(cwd, baseRef);
	const prefix = runGit(cwd, ["rev-parse", "--show-prefix"]).replace(/\n$/, "");
	const path = prefix + relPath.split(sep).join("/");
	const parts = path.split("/");
	let folder = join(cwd, prefix.replace(/[^/]+/g, ".."));
	try {
		for (const [i, part] of parts.entries()) {
			const entries = new Map<string, string[]>();
			for (const line of runGit(cwd, ["ls-tree", "-z", "--full-tree", object]).split("\0")) {
				const tab = line.indexOf("\t");
				if (tab > 0) entries.set(line.slice(tab + 1), line.slice(0, tab).split(" "));
			}
			const name = findName([...entries.keys()], part, folder);
			if (name === undefined) return { path };
			const [mode = "", , id = ""] = entries.get(name) ?? [];
			const wanted = i < parts.length - 1 ? "a folder" : "a file";
			const kind = GIT_KINDS[mode] ?? "a file";
			if (kind !== wanted) {
				throw new ReviewBaselineError(`"${parts.slice(0, i + 1).join("/")}" is ${kind} there, not ${wanted}`);
			}
			object = id;
			folder = join(folder, part);
		}
		return { path, content: runGit(cwd, ["cat-file", "blob", object]) };
	} catch (error) {
		throw new ReviewBaselineError(`cannot read "${baseRef}:${path}": ${(error as Error).message}`);
	}
}

/** The path of a project file in `baseDir`, or undefined when nothing is there. What cannot be read is an error. */
export function findBaselineFile(projectDir: string, baseDir: string, relPath: string): string | undefined {
	let path = baseDir;
	let folder = projectDir;
	for (const part of relPath.split("/")) {
		let next = join(path, part);
		if (!existsSync(next)) {
			const from = relative(realpathSync(baseDir), realpathSync(path));
			if (from === ".." || from.startsWith(`..${sep}`)) {
				throw new ReviewBaselineError(`"${relative(baseDir, path)}" leads outside the baseline directory`);
			}
			const name = findName(readdirSync(path), part, folder);
			if (name === undefined) return undefined;
			next = join(path, name);
			statSync(next);
		}
		path = next;
		folder = join(folder, part);
	}
	return path;
}

/**
 * Finds `name` in a baseline folder. It may be spelled otherwise there, in the other Unicode form or, if the disk that
 * has the project's `folder` ignores it, in other letter case. Any other difference in case is an error, and so are two
 * names that the disk takes for one: the caller must not take another file for the baseline, or a renamed one for new.
 */
function findName(names: string[], name: string, folder: string): string | undefined {
	const key = (text: string) => text.normalize("NFC").toLowerCase();
	const isSame = (other: string) => isSameFile(join(folder, name), join(folder, other));
	const alike = names.filter((other) => other !== name && key(other) === key(name));
	const exact = names.includes(name);
	if (exact && !alike.some(isSame)) return name;
	const [other] = alike;
	if (other === undefined) return undefined;
	if (exact || alike.length > 1) {
		const all = (exact ? [name, ...alike] : alike).map((n) => `"${n}"`).join(" and ");
		throw new ReviewBaselineError(`${all} differ only in letter case or accents there, so the right one is not clear`);
	}
	if (other.normalize("NFC") === name.normalize("NFC") || isSame(other)) return other;
	throw new ReviewBaselineError(`the name there is "${other}", not "${name}"`);
}

function isSameFile(a: string, b: string): boolean {
	const [x, y] = [a, b].map((path) => statSync(path, { throwIfNoEntry: false }));
	return x !== undefined && y !== undefined && x.dev === y.dev && x.ino === y.ino;
}

export function resolveGitCommit(cwd: string, ref: string): string {
	try {
		return runGit(cwd, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
	} catch (error) {
		throw new ReviewBaselineError(`invalid git baseline ref "${ref}": ${(error as Error).message}`);
	}
}

/** A copy of the project at a Git revision, in a temporary folder. */
export interface ExtractedRevision {
	dir: string;
	revision: string;
	/** What Git tracks there and the copy can show. */
	files: string[];
	/** Tracked links whose target is not in the copy: it is outside the project, or Git does not track it. */
	unreadable: string[];
	/** Tracked links to files of the copy, with their targets. */
	links: { path: string; target: string }[];
	cleanup: () => void;
}

/**
 * Read-only git helper: checks `baseRef` out into an isolated temp directory, through an index of its own, so
 * Astrograph can index the baseline without touching the checked-out branch, the working tree or the Git folder.
 * Unlike `git archive` it leaves no tracked file out, and Git itself says which files those are.
 */
export function extractGitRefToTemp(projectDir: string, baseRef: string): ExtractedRevision {
	const root = resolve(projectDir);
	const sha = resolveGitCommit(root, baseRef);
	const temp = realpathSync(mkdtempSync(join(tmpdir(), "astrograph-review-base-")));
	const cleanup = () => rmSync(temp, { recursive: true, force: true });
	try {
		const git = (...args: string[]) => runGitOnIndex(root, join(temp, "index"), args);
		git("read-tree", sha);
		// Only the files below `root`, which keep their path from the root of the repository.
		git("checkout-index", "--all", "--force", `--prefix=${join(temp, "tree")}/`);
		const dir = join(temp, "tree", git("rev-parse", "--show-prefix").replace(/\n$/, ""));
		mkdirSync(dir, { recursive: true });

		const files: string[] = [];
		const unreadable: string[] = [];
		const links: ExtractedRevision["links"] = [];
		for (const line of git("ls-files", "-z", "--stage").split("\0")) {
			if (!line) continue;
			const path = line.slice(line.indexOf("\t") + 1);
			if (line.startsWith("120000")) {
				const target = existsSync(join(dir, path)) ? relative(dir, realpathSync(join(dir, path))) : "..";
				if (target === ".." || target.startsWith(`..${sep}`) || isAbsolute(target)) {
					unreadable.push(path);
					continue;
				}
				links.push({ path, target: target.split(sep).join("/") });
			}
			files.push(path);
		}
		return { dir, revision: `git:${sha}`, files, unreadable, links, cleanup };
	} catch (error) {
		cleanup();
		throw new ReviewBaselineError(`cannot extract "${baseRef}": ${(error as Error).message}`);
	}
}

/**
 * Files of the baseline that cannot be compared, so their symbols were neither removed nor added: one index skipped
 * the file, for its size or because Git ignores it there, or it is a link that the copy of the baseline cannot follow.
 * `skipped` has those that the project still has and did not index.
 */
export function findNotCompared(
	projectDir: string,
	config: Config,
	project: Graph,
	baseline: Graph,
	{ files, unreadable }: Pick<ExtractedRevision, "files" | "unreadable">,
): { notCompared: string[]; skipped: string[] } {
	const root = realpathSync(projectDir);
	const inProject = new Set(project.files().map((f) => f.path));
	const inBaseline = new Set(baseline.files().map((f) => f.path));
	const links = indexableNames(unreadable, config);
	const skipped = [...inBaseline, ...links].filter((path) => !inProject.has(path) && isFileAt(root, path));
	const onlyInProject = files.filter((path) => inProject.has(path) && !inBaseline.has(path));
	return { notCompared: [...skipped, ...links, ...onlyInProject], skipped };
}

/**
 * Whether `root` has a file with exactly this name, and not one that a link or a disk that ignores case leads to. When
 * it cannot be known, because a folder is not readable or the file disappears meanwhile, the answer is yes: a file that
 * was not compared is better than a false removal.
 */
function isFileAt(root: string, path: string): boolean {
	const same = (a: string, b: string) => a.normalize("NFC") === b.normalize("NFC");
	const file = join(root, path);
	const folder = dirname(file);
	try {
		if (!statSync(file).isFile()) return false;
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		return code !== "ENOENT" && code !== "ENOTDIR";
	}
	try {
		return same(realpathSync(folder), folder) && readdirSync(folder).some((name) => same(name, basename(file)));
	} catch {
		return true;
	}
}
