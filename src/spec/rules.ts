import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { type Graph, loadConfig, type SymbolInfo } from "../core";
import { estimateTokens } from "../format";
import {
	type BindingsDocument,
	type OperationBindingSummary,
	type ResolvedBindingEntry,
	resolveBindings,
	validateBindingsFile,
} from "./bindings";
import {
	type CaseEvaluation,
	type CaseOutcome,
	computeSourceRevision,
	type EvidenceDocument,
	type EvidenceEvaluation,
	evaluateEvidence,
	type ObservationRecord,
	validateEvidenceFile,
} from "./evidence";
import {
	decodeHandle,
	digest,
	encodeHandle,
	type Handle,
	type Revisions,
	RulesQueryError,
	type TargetKind,
	type View,
} from "./handle";
import type { JsonValue, SpecDiagnostic, SpecDocument, SpecRule } from "./types";
import { canonicalJson, validateSpecFile } from "./validate";

export { RulesQueryError, TARGET_KINDS, type TargetKind, VIEWS, type View } from "./handle";

/**
 * `rules`: what governs a rule, operation or mapped symbol, and what has been observed there.
 *
 * The default answer is a ranked list of (rule, operation) pairs without source or payloads.
 * Cases, logs and code are separate views. Every answer carries one handle (see handle.ts)
 * that reopens it, continues it, or expands one of its items.
 */
export interface RulesInput {
	target?: string;
	kind?: TargetKind;
	spec?: string;
	bindings?: string;
	evidence?: string;
	view?: View;
	item?: number;
	resume?: string;
	offset?: number;
	maxTokens: number;
}

/** `uncovered`: the rule governs the operation but none of its examples applies to it. */
type PairOutcome = CaseOutcome | "uncovered";

/** Contradictions first, then whatever is unverified, passing pairs last. */
const PRIORITY: PairOutcome[] = [
	"mismatch",
	"error",
	"setup-failed",
	"stale",
	"missing",
	"uncovered",
	"skipped",
	"pass",
];

interface Pair {
	rule: SpecRule;
	binding: OperationBindingSummary;
	/** Most urgent first. */
	cases: CaseEvaluation[];
	outcome: PairOutcome;
	/** Observations of this rule and operation whose case the spec no longer has. */
	unmatched: ObservationRecord[];
	/** The queried symbol is only one of several candidates for this operation's binding. */
	uncertain: boolean;
}

interface Row {
	/** Printed above the row when it changes, and again at the top of a page. */
	group?: string;
	text: string;
	/** Follows the row unless this page already shows the same text. */
	once?: string;
	/** Shorter versions for a tight budget, longest first. Each says what it leaves out. */
	short?: string[];
	outcome?: PairOutcome;
}

interface Header {
	full: string[];
	/** For a budget the full header would eat; says what it leaves out. */
	short: string;
}

/**
 * Longest line in a detail view. Longer text continues on the next rows, so paging can reach all of
 * it. Short enough for one row, its group and a handle to fit in about 200 tokens.
 */
const LINE_CHARS = 160;

export function queryRules(graph: Graph, input: RulesInput): string {
	const from = input.resume === undefined ? undefined : decodeHandle(input.resume);
	if (from && [input.target, input.kind, input.spec, input.bindings, input.evidence].some((v) => v !== undefined)) {
		throw new RulesQueryError("resume already carries target, kind, spec, bindings and evidence; pass it without them");
	}
	const specPath = from?.spec ?? input.spec;
	const target = from?.target ?? input.target?.trim();
	if (!target) throw new RulesQueryError("missing target: a rule ID, operation ID or mapped symbol (or pass resume)");
	if (!specPath) throw new RulesQueryError("missing spec: the project-relative path of the YAML rule spec");

	const specFile = projectFile(graph.root, specPath, "spec");
	const spec = documentOf("spec", validateSpecFile(specFile.path, specFile.name));
	const bindingsPath = from ? from.bindings : input.bindings;
	const bindingsFile = bindingsPath ? projectFile(graph.root, bindingsPath, "bindings") : undefined;
	const bindings = bindingsFile && documentOf("bindings", validateBindingsFile(bindingsFile.path, bindingsFile.name));
	const evidencePath = from ? from.evidence : input.evidence;
	const evidenceFile = evidencePath ? projectFile(graph.root, evidencePath, "evidence") : undefined;
	const evidence = evidenceFile && documentOf("evidence", validateEvidenceFile(evidenceFile.path, evidenceFile.name));

	const sourceRevision = computeSourceRevision(graph.root).revision;
	const evaluation = evaluateEvidence({ spec, sourceRevision, evidence });
	const revisions: Revisions = {
		spec: digest(evaluation.specRevision),
		// The index config decides which files a binding can resolve to, and lives outside the source revision.
		source: digest(sourceRevision + JSON.stringify(loadConfig(graph.root))),
		bindings: bindings ? digest(canonicalJson(bindings as unknown as JsonValue)) : "",
		evidence: evidence ? digest(canonicalJson(evidence as unknown as JsonValue)) : "",
	};
	if (from) rejectOtherRevision(from, revisions);

	const resolved = resolveTarget(graph, spec, target, from?.kind ?? input.kind, input.maxTokens);
	if (typeof resolved === "string") return resolved;
	if (resolved.kind === "symbol" && !bindings) {
		throw new RulesQueryError("a symbol target needs bindings: the YAML file that maps operations to symbols");
	}
	const { pairs, notes } = selectPairs(graph, spec, bindings, evaluation, resolved);
	if (pairs.length === 0) {
		return withinBudget(
			[`No rule in ${specFile.name} is linked to ${resolved.kind} ${resolved.id}.`, ...notes].join("\n"),
			input.maxTokens,
		);
	}

	const item = input.item ?? (input.view === "summary" ? undefined : from?.item);
	const view =
		input.view ?? (input.item !== undefined && (from?.view ?? "summary") === "summary" ? "cases" : from?.view);
	if (item !== undefined && (!Number.isInteger(item) || item < 1 || item > pairs.length)) {
		throw new RulesQueryError(`item must be between 1 and ${pairs.length}`);
	}
	if (item !== undefined && view === "summary") {
		throw new RulesQueryError("item selects one entry for view=cases, logs or code; the summary lists all of them");
	}
	const handle: Handle = {
		spec: specFile.name,
		bindings: bindingsFile?.name,
		evidence: evidenceFile?.name,
		kind: resolved.kind,
		target: resolved.id,
		view: view ?? "summary",
		item,
		offset: 0,
		revisions,
	};
	// The offset in a handle counts rows of its own view and item; it means nothing in another list.
	const sameList = from?.view === handle.view && from.item === handle.item;
	const offset = input.offset ?? (sameList ? (from?.offset ?? 0) : 0);

	// Whatever is not stale or missing was recorded at this revision, also a skipped or failed run.
	const current = pairs.flatMap((p) => p.cases).filter((c) => c.outcome !== "stale" && c.outcome !== "missing").length;
	const unmatched = pairs.reduce((sum, p) => sum + p.unmatched.length, 0);
	if (unmatched > 0)
		notes.push(`${unmatched} observation(s) match no approved case; their entries say where to read them.`);
	const subject = `Rules for ${resolved.kind} ${resolved.id}: ${pairs.length} rule/operation pair(s), ${tally(pairs.map((p) => p.outcome))}`;
	const revisionLine = `spec ${specFile.name} ${shortRevision(evaluation.specRevision)} · source ${shortRevision(sourceRevision)} · ${evidenceFile ? `evidence ${evidenceFile.name}` : "no evidence file given"}`;
	const summary = handle.view === "summary";
	const cutNotes = summary ? notes.length + (current > 0 ? 1 : 0) : 0;
	const cut = ["revisions", ...(cutNotes > 0 ? [`${cutNotes} note(s)`] : [])].join(" and ");
	const header: Header = {
		full: summary
			? [
					subject,
					revisionLine,
					`Bindings are static links, not evidence.${current > 0 ? ` Editing source makes ${current} current observation(s) stale.` : ""}`,
					...notes,
				]
			: [subject, revisionLine],
		short: `${subject}${evidenceFile ? "" : "; no evidence file"}. Header cut (${cut}); raise maxTokens.`,
	};

	const chosen = pairs.map((pair, i) => ({ pair, n: i + 1 })).filter(({ n }) => item === undefined || n === item);
	if (summary) return renderPage(header, summaryRows(pairs), offset, handle, input.maxTokens);
	const rows =
		handle.view === "cases"
			? chosen.flatMap(({ pair, n }) => caseRows(pair, n))
			: handle.view === "logs"
				? chosen.flatMap(({ pair, n }) => logRows(pair, n, evidence))
				: codeRows(graph, chosen);
	return renderPage(header, rows, offset, handle, input.maxTokens);
}

/** Resolves inside the project only: a handle has to mean the same file in another checkout. */
function projectFile(root: string, input: string, what: string): { path: string; name: string } {
	const base = realpathSync(root);
	let path: string;
	try {
		path = realpathSync(resolve(base, input));
	} catch {
		throw new RulesQueryError(`cannot read ${what} file "${input}" (paths are relative to the project root)`);
	}
	const name = relative(base, path).replace(/\\/g, "/");
	if (name === ".." || name.startsWith("../") || isAbsolute(name)) {
		throw new RulesQueryError(
			`${what} file "${input}" is outside the project; keep it inside so a handle can reopen it (.astrograph/ does not affect the source revision)`,
		);
	}
	return { path, name };
}

function documentOf<T>(
	what: string,
	result: { ok: true; document: T } | { ok: false; diagnostics: SpecDiagnostic[] },
): T {
	if (result.ok) return result.document;
	const shown = result.diagnostics.slice(0, 5).map((d) => {
		const at = d.location ? `:${d.location.line}:${d.location.col}` : "";
		return `  ${d.file}${at} ${clip(d.message, 200)}`;
	});
	const more = result.diagnostics.length - shown.length;
	throw new RulesQueryError(
		[
			`invalid ${what} file:`,
			...shown,
			...(more > 0 ? [`  … ${more} more; run \`astrograph spec\` on the file`] : []),
		].join("\n"),
	);
}

/** The target's kind and durable name, or the text explaining why it does not name one thing. */
function resolveTarget(
	graph: Graph,
	spec: SpecDocument,
	target: string,
	kind: TargetKind | undefined,
	maxTokens: number,
): { kind: TargetKind; id: string; symbol?: SymbolInfo } | string {
	// `#id` from another answer is only valid for this index: turn it into a path before it can reach a handle.
	const byId = /^#\d+$/.test(target) ? graph.lookup(target).symbol : undefined;
	const symbol = graph.resolveStrict(byId ? `${byId.path}:${byId.qualifiedName}` : target);
	const kinds: TargetKind[] = [];
	if (spec.rules.some((r) => r.id === target)) kinds.push("rule");
	if (spec.operations.some((o) => o.id === target)) kinds.push("operation");
	if (symbol.status !== "missing") kinds.push("symbol");
	const matching = kind ? kinds.filter((k) => k === kind) : kinds;

	if (matching.length > 1) {
		const text = `"${target}" names a ${matching.join(" and a ")}; pass kind=${matching.join("|")}.`;
		return withinBudget(text, maxTokens);
	}
	const only = matching[0];
	if (only === "rule" || only === "operation") return { kind: only, id: target };
	if (symbol.symbol && only) {
		return { kind: only, id: `${symbol.symbol.path}:${symbol.symbol.qualifiedName}`, symbol: symbol.symbol };
	}
	const problem = only
		? `"${target}" is ambiguous: ${symbol.reason}. Pass one as path:qualifiedName.`
		: `No ${kind ?? "rule, operation or symbol"} matches "${target}".`;
	const candidates = kind === undefined || kind === "symbol" ? symbol.candidates : [];
	const listing = (shown: number) =>
		[
			problem,
			...candidates.slice(0, shown).map((c) => `  ${c.path}:${c.qualifiedName} (${c.kind}, line ${c.startLine})`),
			...(shown < candidates.length ? [`  … at least ${candidates.length - shown} more; use astrograph_search`] : []),
		].join("\n");
	let shown = Math.min(5, candidates.length);
	while (shown > 0 && estimateTokens(listing(shown)) > maxTokens) shown--;
	return withinBudget(listing(shown), maxTokens);
}

function selectPairs(
	graph: Graph,
	spec: SpecDocument,
	bindings: BindingsDocument | undefined,
	evaluation: EvidenceEvaluation,
	target: { kind: TargetKind; id: string; symbol?: SymbolInfo },
): { pairs: Pair[]; notes: string[] } {
	const rules = target.kind === "rule" ? spec.rules.filter((r) => r.id === target.id) : spec.rules;
	// Resolving a binding queries the index; for a rule or operation only its own bindings matter.
	const wanted =
		target.kind === "symbol"
			? undefined
			: new Set(target.kind === "operation" ? [target.id] : rules.flatMap((r) => r.operations));
	const resolution = resolveBindings({
		spec,
		bindings: bindings && {
			...bindings,
			bindings: bindings.bindings.filter((b) => !wanted || wanted.has(b.operation)),
		},
		graph,
	});

	const notes: string[] = [];
	const selected = new Map<string, { binding: OperationBindingSummary; uncertain: boolean }>();
	const isTarget = (s: SymbolInfo | undefined) => s !== undefined && s.id === target.symbol?.id;
	let unresolved = 0;
	for (const binding of resolution.operations) {
		if (wanted) {
			if (wanted.has(binding.operation.id)) selected.set(binding.operation.id, { binding, uncertain: false });
			continue;
		}
		const bound = binding.entries.some((e) => isTarget(e.symbol));
		const candidate = binding.entries.some((e) => e.status === "ambiguous" && e.candidates.some(isTarget));
		if (bound || candidate) selected.set(binding.operation.id, { binding, uncertain: !bound });
		else unresolved += binding.entries.filter((e) => e.status !== "bound").length;
	}
	if (target.kind === "symbol") {
		const undeclared = resolution.extraBindings.filter((e) => isTarget(e.symbol)).length;
		if (undeclared > 0)
			notes.push(`${undeclared} binding(s) of this symbol name an operation the spec does not declare.`);
		if (unresolved > 0) {
			notes.push(
				`${unresolved} other binding(s) do not resolve and could belong here; see \`astrograph spec bindings\`.`,
			);
		}
		if (selected.size === 0) {
			notes.push(
				"It is not a bound entry point, which does not mean no rule applies: use astrograph_callers to find a bound caller.",
			);
		}
	}

	const key = (rule: string, operation: string) => `${rule}\0${operation}`;
	const casesByPair = groupBy(evaluation.cases, (c) => key(c.ruleId, c.operation));
	const unmatchedByPair = groupBy(evaluation.unmatchedObservations, (o) => key(o.rule, o.operation));
	const pairs: Pair[] = [];
	for (const rule of rules) {
		for (const operation of rule.operations) {
			const hit = selected.get(operation);
			if (!hit) continue;
			const own = [...(casesByPair.get(key(rule.id, operation)) ?? [])].sort(
				(a, b) => priority(a.outcome) - priority(b.outcome),
			);
			const unmatched = unmatchedByPair.get(key(rule.id, operation)) ?? [];
			pairs.push({ rule, ...hit, cases: own, unmatched, outcome: own[0]?.outcome ?? "uncovered" });
		}
	}
	const unsure = (p: Pair) => (p.uncertain || p.binding.status !== "bound" ? 0 : 1);
	pairs.sort(
		(a, b) =>
			priority(a.outcome) - priority(b.outcome) ||
			unsure(a) - unsure(b) ||
			compare(a.rule.id, b.rule.id) ||
			compare(a.binding.operation.id, b.binding.operation.id),
	);
	return { pairs, notes };
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
	const groups = new Map<string, T[]>();
	for (const item of items) {
		const group = groups.get(key(item));
		if (group) group.push(item);
		else groups.set(key(item), [item]);
	}
	return groups;
}

const priority = (outcome: PairOutcome) => PRIORITY.indexOf(outcome);
/** Not localeCompare: the order must be the same on every machine that opens the handle. */
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function rejectOtherRevision(from: Handle, now: Revisions): void {
	const changed = (Object.keys(now) as (keyof Revisions)[]).filter((key) => now[key] !== from.revisions[key]);
	if (changed.length === 0) return;
	const again = [
		`target=${from.target}`,
		`kind=${from.kind}`,
		`spec=${from.spec}`,
		...(from.bindings ? [`bindings=${from.bindings}`] : []),
		...(from.evidence ? [`evidence=${from.evidence}`] : []),
	].join(" ");
	throw new RulesQueryError(
		`resume handle is from another revision (changed: ${changed.join(", ")}), so its order and evidence no longer apply. Query again with ${again}`,
	);
}

function summaryRows(pairs: Pair[]): Row[] {
	return pairs.map((pair, i) => {
		const { rule, binding, cases, outcome, unmatched } = pair;
		const extra = unmatched.length > 0 ? `; ${unmatched.length} unmatched, see item=${i + 1} view=logs` : "";
		const lines = [
			`${i + 1}. [${outcome}] ${rule.id} · ${binding.operation.id} — ${clip(rule.title, 100)}`,
			`   static binding: ${bindingLine(pair)}`,
			`   observations: ${cases.length === 0 ? "no approved case covers this operation" : tally(cases.map((c) => c.outcome))}${extra}`,
			...cases.slice(0, 2).map((c) => `   - ${clip(c.caseName, 80)}: ${caseLine(c)}`),
		];
		if (cases.length > 2) lines.push(`   … ${cases.length - 2} more case(s) in view=cases item=${i + 1}`);
		const title = `${i + 1}. [${outcome}] ${rule.id} · ${binding.operation.id}`;
		const details = `item=${i + 1} view=cases`;
		const short = [
			[
				title,
				`   static binding: ${bindingLine(pair)}`,
				`   observations: ${tally(cases.map((c) => c.outcome)) || "no approved case"}${extra}`,
				`   cut: title, why, ${cases.length} case(s); see ${details}`,
			].join("\n"),
			`${title}; static binding ${binding.status}; cut: title, why, ${cases.length} case(s), entry point; see ${details}${extra}`,
		];
		return { text: lines.join("\n"), once: `   why (${rule.id}): ${clip(rule.rationale, 140)}`, short, outcome };
	});
}

function bindingLine({ binding, uncertain }: Pair): string {
	if (binding.entries.length === 0) return "unbound (no entry point mapped)";
	// Show what does not resolve before what does.
	const entries = [...binding.entries].sort((a, b) => Number(a.status === "bound") - Number(b.status === "bound"));
	const first = entries[0] as ResolvedBindingEntry;
	const more = entries.length > 1 ? ` (+${entries.length - 1} more in view=code)` : "";
	const maybe = uncertain ? "; the queried symbol is one candidate" : "";
	if (first.symbol) return `bound to ${location(first.symbol)}${more}`;
	return `${first.status}: ${clip(first.target, 120)} (${clip(first.reason ?? "", 120)})${maybe}${more}`;
}

function caseLine(c: CaseEvaluation): string {
	const expected = `expected ${clip(canonicalJson(c.expected), 100)}`;
	switch (c.outcome) {
		case "pass":
			return `${expected}, observed the same`;
		case "mismatch":
			return `${expected}, observed ${clip(canonicalJson(c.actual ?? null), 100)}`;
		case "missing":
			return `${expected}, no observation recorded`;
		case "stale":
			return `${expected}, observed at another ${(c.staleReasons ?? []).join(" and ")}`;
		default:
			return `${expected}, ${c.outcome}: ${clip(c.message ?? "", 80)}`;
	}
}

const pairTitle = ({ rule, binding }: Pair, n: number) => `${n}. ${rule.id} · ${binding.operation.id}`;

function caseRows(pair: Pair, n: number): Row[] {
	const title = pairTitle(pair, n);
	const rows = [...textRows(title, "title", pair.rule.title), ...textRows(title, "why", pair.rule.rationale.trimEnd())];
	pair.cases.forEach((c, i) => {
		const group = `${title} · case ${i + 1}/${pair.cases.length} [${c.outcome}]`;
		rows.push(
			...textRows(group, "name", c.caseName),
			...textRows(group, "input", canonicalJson(c.input)),
			...textRows(group, "expected", canonicalJson(c.expected)),
		);
		const label = c.outcome === "stale" ? "observed (stale)" : "observed";
		rows.push(...textRows(group, label, c.actual === undefined ? "(nothing)" : canonicalJson(c.actual)));
	});
	if (pair.cases.length === 0) rows.push({ group: title, text: "  no approved case covers this operation" });
	return rows;
}

function logRows(pair: Pair, n: number, evidence: EvidenceDocument | undefined): Row[] {
	const title = pairTitle(pair, n);
	const rows: Row[] =
		pair.cases.length === 0 ? [{ group: title, text: "  no approved case covers this operation" }] : [];
	pair.cases.forEach((c, i) => {
		const group = `${title} · case ${i + 1}/${pair.cases.length} [${c.outcome}]`;
		// The evaluation replaces a stale record's own status and message; the log shows what was recorded.
		const record = evidence?.observations.find(
			(o) => o.rule === c.ruleId && o.operation === c.operation && o.case.trim() === c.caseName.trim(),
		);
		rows.push(...textRows(group, "name", c.caseName));
		if (evidence && record) rows.push(...recordRows(group, record, evidence));
		else rows.push({ group, text: "  no observation recorded" });
	});
	pair.unmatched.forEach((record, i) => {
		const group = `${title} · unmatched observation ${i + 1}/${pair.unmatched.length}`;
		rows.push(...textRows(group, "case", record.case));
		// No approved case means view=cases cannot show the result, so it goes here.
		if (record.actual !== undefined) rows.push(...textRows(group, "observed", canonicalJson(record.actual)));
		if (evidence) rows.push(...recordRows(group, record, evidence));
	});
	return rows;
}

function recordRows(group: string, record: ObservationRecord, evidence: EvidenceDocument): Row[] {
	const spec = record.specRevision ?? evidence.specRevision;
	const source = record.sourceRevision ?? evidence.sourceRevision;
	return [
		...textRows(group, "status", record.status),
		...(record.source ? textRows(group, "source", record.source) : []),
		...(record.message ? textRows(group, "message", record.message) : []),
		...textRows(group, "recorded at", `spec ${spec} source ${source}`),
	];
}

function codeRows(graph: Graph, chosen: { pair: Pair; n: number }[]): Row[] {
	const rows: Row[] = [];
	const seen = new Set<string>();
	for (const { pair, n } of chosen) {
		const { operation, entries } = pair.binding;
		if (seen.has(operation.id)) continue;
		seen.add(operation.id);
		if (entries.length === 0)
			rows.push({ group: pairTitle(pair, n), text: "  unbound: no entry point mapped, no source to show" });
		for (const entry of entries) {
			const { symbol } = entry;
			if (!symbol) {
				const group = `${operation.id}: ${entry.status} binding`;
				rows.push(...textRows(group, "target", `${entry.target} (${entry.reason ?? "does not resolve"})`));
				for (const c of entry.candidates) rows.push(...textRows(group, "candidate", location(c)));
				continue;
			}
			const group = `${operation.id}: ${location(symbol)}`;
			const code = graph.code(symbol, Number.POSITIVE_INFINITY);
			if (code === undefined) {
				rows.push({ group, text: "  source file is not readable" });
				continue;
			}
			code.split("\n").forEach((line, i) => {
				splitText(line).forEach((part, j) => {
					rows.push({ group, text: j === 0 ? `${symbol.startLine + i}│ ${part}` : `  ↳ ${part}` });
				});
			});
		}
	}
	return rows;
}

const location = (s: SymbolInfo) => `${s.path}:${s.qualifiedName} (${s.kind}, lines ${s.startLine}-${s.endLine})`;

/** `label: text`, one row per line; `↳` marks a line split only for length. */
function textRows(group: string, label: string, text: string): Row[] {
	return text.split("\n").flatMap((line, i) =>
		splitText(line).map((part, j) => ({
			group,
			text: i === 0 && j === 0 ? `  ${label}: ${part}` : j === 0 ? `    ${part}` : `  ↳ ${part}`,
		})),
	);
}

function splitText(text: string): string[] {
	const parts: string[] = [];
	let start = 0;
	while (text.length - start > LINE_CHARS) {
		let end = start + LINE_CHARS;
		const last = text.charCodeAt(end - 1);
		if (last >= 0xd800 && last <= 0xdbff) end--; // keep a surrogate pair together
		parts.push(text.slice(start, end));
		start = end;
	}
	parts.push(text.slice(start));
	return parts;
}

/**
 * Header, the rows that fit from `offset`, and how to go on, never above `maxTokens`. When not even
 * one row fits, the header, the closing and then the rows switch to shorter forms that name what
 * they leave out. When the shortest form is still too long the query fails with the budget it
 * needs: printing no row would hand back a handle that never advances.
 */
function renderPage(header: Header, rows: Row[], offset: number, handle: Handle, maxTokens: number): string {
	if (!Number.isInteger(offset) || offset < 0 || offset >= rows.length) {
		throw new RulesQueryError(`offset must be between 0 and ${rows.length - 1}`);
	}
	const summary = handle.view === "summary";
	const closing = (end: number, compact: boolean, level: number): string => {
		const left = rows.length - end;
		const resume = `resume=${encodeHandle({ ...handle, offset: left > 0 ? end : 0 })}`;
		const range = `showing ${offset + 1}–${end} of ${rows.length}`;
		const what = summary ? `(${tally(rows.slice(end).map((r) => r.outcome ?? "uncovered"))})` : "line(s)";
		const next =
			left > 0
				? `… ${left} more ${what}; ${range}. Continue with ${resume}`
				: `End of list; ${range}. Reopen with ${resume}`;
		if (!summary || level > 0) return next; // shorter rows name their own item and view
		return compact
			? `${next}\nExpand: item=<number> view=cases|logs|code.`
			: `${next}\nExpand one entry: same resume plus item=<number> view=cases|logs|code.`;
	};
	/** The page with as many rows as fit, or its one-row version when none does. */
	const page = (compact: boolean, level: number): string => {
		const head = (compact ? [header.short] : header.full).join("\n");
		const lines: string[] = [];
		const shown = new Set<string>();
		let group: string | undefined;
		let end = offset;
		let length = head.length + 2;
		for (; end < rows.length; end++) {
			const row = rows[end] as Row;
			const short = level > 0 ? row.short?.[level - 1] : undefined;
			const next = [short ?? row.text];
			if (row.group !== undefined && row.group !== group) next.unshift(row.group);
			if (!short && row.once && !shown.has(row.once)) next.push(row.once);
			length += next.join("\n").length + 1;
			// `length` ends in a newline; one more and the closing complete the page.
			const tokens = Math.ceil((length + 1 + closing(end + 1, compact, level).length) / 4);
			if (tokens > maxTokens && end > offset) break;
			lines.push(...next);
			if (row.once) shown.add(row.once);
			group = row.group;
		}
		return [head, "", ...lines, "", closing(end, compact, level)].join("\n");
	};

	const levels = rows[offset]?.short?.length ?? 0;
	let text = page(false, 0);
	for (let level = 0; level <= levels && estimateTokens(text) > maxTokens; level++) text = page(true, level);
	return withinBudget(text, maxTokens);
}

function withinBudget(text: string, maxTokens: number): string {
	const needed = estimateTokens(text);
	if (needed <= maxTokens) return text;
	throw new RulesQueryError(`maxTokens=${maxTokens} is too small for this answer; retry with maxTokens=${needed}`);
}

function tally(outcomes: PairOutcome[]): string {
	const counts = new Map<PairOutcome, number>();
	for (const outcome of outcomes) counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
	return PRIORITY.filter((outcome) => counts.has(outcome))
		.map((outcome) => `${counts.get(outcome)} ${outcome}`)
		.join(", ");
}

/** One line, cut with the number of characters left out. */
function clip(text: string, max: number): string {
	const line = text.trim().replace(/\s+/g, " ");
	if (line.length <= max) return line;
	const cut = line.slice(0, max).replace(/[\ud800-\udbff]$/, "");
	return `${cut}… (+${line.length - cut.length} chars)`;
}

function shortRevision(revision: string): string {
	return revision.replace(/[0-9a-f]{17,}/g, (hex) => hex.slice(0, 12));
}
