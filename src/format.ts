import { createHash } from "node:crypto";
import type {
	AffectedResult,
	AmbiguousCallees,
	ContextEntry,
	Edge,
	ExploreFile,
	FileInfo,
	ImpactEntry,
	Lookup,
	PossibleCallerSummary,
	PossibleCallers,
	Resolution,
	Status,
	SymbolInfo,
	TraceStep,
} from "./core";
import { cite, formatCitation, spanDigest } from "./docs/citation";
import { DocumentsError, shorten } from "./docs/document";
import { excerpt } from "./docs/excerpt";
import type { DocumentHit, DocumentSearch } from "./docs/search";

/**
 * Plain-text renderers shared by the CLI and the MCP server.
 *
 * Every renderer works against a token budget. What does not fit is counted
 * and the output says how to get it (`offset=`, a narrower call, a bigger
 * `maxTokens`): an agent must never mistake a cut list for a complete one.
 */

/** Rough token estimate (~4 characters per token for code and English). */
export function estimateTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

/** Room kept for the trailing "… N more" note. */
const RESERVE = 40;

/** Output lines collected under a token budget. */
export class Out {
	private readonly lines: string[] = [];
	private used = 0;

	constructor(
		readonly maxTokens: number,
		public reserve = RESERVE,
	) {}

	/** Always added: headers and notes. */
	add(...lines: string[]): this {
		for (const line of lines) {
			this.lines.push(line);
			this.used += estimateTokens(line) + 1;
		}
		return this;
	}

	/** Added only if it fits while keeping room for a closing note. */
	fit(text: string): boolean {
		const cost = estimateTokens(text) + 1;
		if (this.used + cost > this.maxTokens - this.reserve) return false;
		this.lines.push(text);
		this.used += cost;
		return true;
	}

	/** Tokens still available for content. */
	get left(): number {
		return this.maxTokens - this.reserve - this.used;
	}

	toString(): string {
		return this.lines.join("\n");
	}
}

export interface Page {
	offset: number;
	limit: number;
	/** The argument that continues after the first `shown` items. Default `offset=`. */
	next?: (shown: number) => string;
}

/**
 * Renders `items[offset, offset+limit)` as far as the budget allows, optionally
 * grouped under a header line, and closes with how to get the rest.
 */
function renderList<T>(
	out: Out,
	items: T[],
	page: Page,
	line: (item: T) => string,
	group?: (item: T) => string,
	/** How to get the rest when there is no `offset` to continue with. */
	hint?: string,
): number {
	const end = Math.min(items.length, page.offset + page.limit);
	let current: string | undefined;
	let shown = page.offset;
	for (let i = page.offset; i < end; i++) {
		const item = items[i] as T;
		const header = group?.(item);
		const text = header !== undefined && header !== current ? `${header}\n${line(item)}` : line(item);
		if (!out.fit(text)) break;
		current = header;
		shown = i + 1;
	}
	if (shown === page.offset && shown < end) {
		// Not even one fits, so the same offset would give the same answer.
		out.add(`… ${items.length - shown} more (none shown); ${hint ?? "budget reached; raise maxTokens"}`);
	} else if (shown < items.length) {
		const range = `showing ${page.offset + 1}–${shown} of ${items.length}`;
		const next = page.next?.(shown) ?? `offset=${shown}`;
		const how =
			hint ?? (shown < end ? `budget reached; raise maxTokens or continue with ${next}` : `continue with ${next}`);
		out.add(`… ${items.length - shown} more (${range}); ${how}`);
	}
	return shown;
}

export function symbolLine(s: SymbolInfo): string {
	return `${s.kind} ${s.qualifiedName}  ${s.path}:${s.startLine}  #${s.id}`;
}

export function formatSearch(query: string, results: SymbolInfo[], page: Page, maxTokens: number): string {
	if (results.length === 0) return `No symbols match "${query}".`;
	const out = new Out(maxTokens).add(`Symbols matching "${query}":`);
	renderList(out, results, page, (s) => `  ${symbolLine(s)}`);
	return out.toString();
}

export function formatNotFound(ref: string, lookup: Lookup): string {
	const lines = [`No symbol matches "${ref}".`];
	if (lookup.alternatives.length > 0) {
		lines.push("Closest matches:", ...lookup.alternatives.map((s) => `  ${symbolLine(s)}`));
	}
	return lines.join("\n");
}

function alsoMatches(out: Out, lookup: Lookup): void {
	if (lookup.alternatives.length === 0) return;
	out.add("", "Other symbols share this name (pass #id to pick one):");
	for (const s of lookup.alternatives) if (!out.fit(`  ${symbolLine(s)}`)) break;
}

export function formatNode(
	lookup: Lookup & { symbol: SymbolInfo },
	extra: {
		parent?: SymbolInfo;
		members: SymbolInfo[];
		callers: number;
		possible: number;
		callees: number;
		code?: string;
	},
	maxTokens: number,
): string {
	const s = lookup.symbol;
	const out = new Out(maxTokens).add(
		`${s.kind} ${s.qualifiedName}  #${s.id}`,
		`  location: ${s.path}:${s.startLine}-${s.endLine}`,
		`  signature: ${s.signature}`,
	);
	if (extra.parent) out.add(`  member of: ${extra.parent.qualifiedName}  #${extra.parent.id}`);
	const possible = extra.possible ? ` (+${extra.possible} possible, see astrograph_callers #${s.id})` : "";
	out.add(`  referenced by: ${extra.callers}${possible}   references: ${extra.callees}`);
	if (extra.code) {
		const block = codeBlock(s, extra.code, out.left - 30);
		if (!out.fit(`\n${block}`)) {
			out.add("", `… lines ${s.startLine}-${s.endLine} not shown (budget); read them directly or raise maxTokens`);
		}
	}
	if (extra.members.length > 0) {
		out.add("", `members (${extra.members.length}):`);
		renderList(
			out,
			extra.members,
			{ offset: 0, limit: extra.members.length },
			(m) => `  ${outlineLine(m, 0)}`,
			undefined,
			`budget reached; see astrograph_outline #${s.id} or raise maxTokens`,
		);
	}
	alsoMatches(out, lookup);
	return out.toString();
}

function edgeTag(edge: Edge): string {
	const kind = edge.kind === "call" ? "" : ` ${edge.kind}`;
	const tag = edge.resolution === "exact" ? "" : `  [${edge.resolution}]`;
	return `${kind}${tag}`;
}

/** "3 call(s) named save have an unknown receiver": why these references have no target. */
function ambiguousSubject(s: SymbolInfo, possible: PossibleCallers): string {
	const noun = ambiguousNoun(possible);
	const why = s.parentId === null ? "match more than one declaration" : "have an unknown receiver";
	return `${possible.total} ${noun} named ${s.name} ${why}`;
}

/** "call(s)" unless some of the references are something else. */
function ambiguousNoun(left: { total: number; calls: number }): string {
	return left.calls === left.total ? "call(s)" : "reference(s)";
}

/**
 * The answer with the fullest wording that stays within the budget; the last, shortest one, when
 * none does. `variants` go from fullest to shortest.
 */
function fitted<T>(variants: T[], maxTokens: number, render: (variant: T) => string): string {
	let text = "";
	for (const variant of variants) {
		text = render(variant);
		if (estimateTokens(text) <= maxTokens) break;
	}
	return text;
}

const NAMES_SHOWN = 3;

/** "astrograph_callers #3 (save: 2), #8 (total: 1) (+2 more)". */
function listWith({ targets }: PossibleCallerSummary): string {
	const shown = targets.slice(0, NAMES_SHOWN).map((t) => `#${t.id} (${t.name}: ${t.count})`);
	const more = targets.length > NAMES_SHOWN ? ` (+${targets.length - NAMES_SHOWN} more)` : "";
	return `astrograph_callers ${shown.join(", ")}${more}`;
}

/** Why an empty `callees` or `trace` may be missing something, and where to look. */
function ambiguousCalleesNote(s: SymbolInfo, left: AmbiguousCallees): string {
	const more = left.names.length > NAMES_SHOWN ? `, +${left.names.length - NAMES_SHOWN} more` : "";
	const names = `${left.names.slice(0, NAMES_SHOWN).join(", ")}${more}`;
	return `${left.total} ${ambiguousNoun(left)} in ${s.qualifiedName} to ${left.names.length} name(s) (${names}) have an unknown target: several symbols share each name. astrograph_callees #${s.id} with includeExternal lists them, one line per name.`;
}

export function formatCallers(
	lookup: Lookup & { symbol: SymbolInfo },
	edges: Edge[],
	/** Fetched from `possibleOffset(edges.length, page)`. */
	possible: PossibleCallers,
	page: Page,
	maxTokens: number,
): string {
	const s = lookup.symbol;
	const heading = possible.total
		? `${ambiguousSubject(s, possible)} and may target this ${s.kind} or another with the same name (not counted above):`
		: "";
	// The reference list leaves room for the heading and the note that says where the rest is.
	const out = new Out(maxTokens, possible.total ? RESERVE + estimateTokens(heading) + 22 : RESERVE);
	let shown = 0;
	if (edges.length === 0) {
		out.add(
			possible.total
				? `No resolved reference to ${s.kind} ${s.qualifiedName} (${s.path}:${s.startLine}).`
				: `Nothing in the index references ${s.qualifiedName}.`,
		);
	} else if (possible.total && page.offset >= edges.length) {
		// A later page: only possible callers are left, so there is no list to head.
		shown = edges.length;
		out.add(
			`${edges.length} reference(s) to ${s.kind} ${s.qualifiedName} (${s.path}:${s.startLine}), all before offset=${page.offset}.`,
		);
	} else {
		out.add(`${edges.length} reference(s) to ${s.kind} ${s.qualifiedName} (${s.path}:${s.startLine}), by file:`);
		shown = renderList(
			out,
			edges,
			page,
			(e) => `  :${e.line}  ${enclosing(e)}${edgeTag(e)}`,
			(e) => e.path,
		);
		inferredNote(out, edges);
	}
	if (possible.total) {
		out.reserve = RESERVE;
		out.add("", heading);
		listPossible(out, possible, edges.length, shown, page);
	}
	alsoMatches(out, lookup);
	return out.toString();
}

/** One `offset` pages through the references first and the possible callers after them. */
export function possibleOffset(references: number, page: Page): number {
	return Math.max(0, page.offset - references);
}

function listPossible(out: Out, possible: PossibleCallers, references: number, shown: number, page: Page): void {
	if (shown < references) {
		out.add(`… not listed yet: they follow the references, from offset=${references}`);
		return;
	}
	const start = possibleOffset(references, page);
	if (start >= possible.total) {
		out.add(`… all of them are before offset=${page.offset}`);
		return;
	}
	const items = possible.edges.slice(0, page.limit - Math.max(0, references - page.offset));
	let end = start;
	for (const e of items) {
		const kind = e.kind === "call" ? "" : ` ${e.kind}`;
		if (!out.fit(`  ${e.path}:${e.line}  ${enclosing(e)}${kind}`)) break;
		end++;
	}
	if (end >= possible.total) return;
	const range = end > start ? `showing ${start + 1}–${end} of ${possible.total}` : `${possible.total} in total`;
	const next = `continue with offset=${references + end}`;
	const cut = end - start < items.length;
	const how = !cut
		? next
		: end > start
			? `budget reached; raise maxTokens or ${next}`
			: "budget reached; raise maxTokens";
	out.add(`… ${possible.total - end} more possible (${range}); ${how}`);
}

function enclosing(edge: Edge): string {
	return edge.symbol ? `${edge.symbol.kind} ${edge.symbol.qualifiedName}  #${edge.symbol.id}` : "(file level)";
}

export function formatCallees(
	lookup: Lookup & { symbol: SymbolInfo },
	edges: Edge[],
	/** Only asked for when `edges` is empty. */
	ambiguous: AmbiguousCallees | undefined,
	page: Page,
	maxTokens: number,
): string {
	const s = lookup.symbol;
	const out = new Out(maxTokens);
	if (edges.length === 0 && ambiguous?.total) {
		const head = `No resolved reference from ${s.qualifiedName} to an indexed symbol.`;
		const count = `${ambiguous.total} ambiguous ${ambiguousNoun(ambiguous)}`;
		const variants = [
			[head, ambiguousCalleesNote(s, ambiguous)],
			[head, `${count} left out; raise maxTokens`],
			[`${s.qualifiedName}: ${count}.`],
		];
		return fitted(variants, maxTokens, (lines) => {
			const short = new Out(maxTokens).add(...lines);
			alsoMatches(short, lookup);
			return short.toString();
		});
	}
	if (edges.length === 0) {
		out.add(`${s.qualifiedName} references no indexed symbols.`);
	} else {
		out.add(`${edges.length} symbol(s) referenced by ${s.kind} ${s.qualifiedName} (call line → target):`);
		renderList(out, edges, page, (e) =>
			e.symbol
				? `  :${e.line}  ${e.symbol.kind} ${e.symbol.qualifiedName}  ${e.symbol.path}:${e.symbol.startLine}  #${e.symbol.id}${edgeTag(e)}`
				: `  :${e.line}  ${e.name}${edgeTag(e)}`,
		);
		inferredNote(out, edges);
	}
	alsoMatches(out, lookup);
	return out.toString();
}

const INFERRED_NOTE = "[inferred] = matched by a unique method name; the receiver's type was not known.";
/** Room kept for both "… N more" and `INFERRED_NOTE`. */
const RESERVE_WITH_NOTE = Math.max(RESERVE, 29 + estimateTokens(INFERRED_NOTE) + 1);

function inferredNote(out: Out, items: readonly { resolution: Resolution }[]): void {
	if (items.some((e) => e.resolution === "inferred")) {
		out.add(INFERRED_NOTE);
	}
}

export function formatImpact(
	lookup: Lookup & { symbol: SymbolInfo },
	entries: ImpactEntry[],
	possible: PossibleCallers,
	members: PossibleCallerSummary,
	page: Page,
	maxTokens: number,
): string {
	const s = lookup.symbol;
	const own = possible.total
		? [
				`${ambiguousSubject(s, possible)} and may also target this ${s.kind}; they are not traversed. List them with astrograph_callers #${s.id}.`,
			]
		: [];
	const render = (notes: string[]) => impactAnswer(lookup, entries, notes, page, maxTokens);
	if (!members.total) return render(own);
	const noun = ambiguousNoun(members);
	const all = members.total + possible.total;
	return fitted(
		[
			[
				...own,
				`${members.total} ${noun} with an unknown receiver may target a member of ${s.qualifiedName} (or a namesake); they are not traversed. List them: ${listWith(members)}`,
			],
			[...own, `${members.total} possible member ${noun} not traversed; raise maxTokens`],
			[`+${all} ambiguous, not traversed.`],
		],
		maxTokens,
		render,
	);
}

function impactAnswer(
	lookup: Lookup & { symbol: SymbolInfo },
	entries: ImpactEntry[],
	notes: string[],
	page: Page,
	maxTokens: number,
): string {
	const s = lookup.symbol;
	const note = notes.join("\n");
	if (entries.length === 0) {
		const out = new Out(maxTokens);
		if (note) out.add(`No resolved reference path leads to ${s.qualifiedName}.`, ...notes);
		else out.add(`Nothing in the index depends on ${s.qualifiedName}.`);
		alsoMatches(out, lookup);
		return out.toString();
	}
	const sorted = [...entries].sort(
		(a, b) =>
			a.depth - b.depth || a.symbol.path.localeCompare(b.symbol.path) || a.symbol.startLine - b.symbol.startLine,
	);
	const hasInferredOnPage = sorted
		.slice(page.offset, page.offset + page.limit)
		.some((e) => e.resolution === "inferred");
	const reserve = (hasInferredOnPage ? RESERVE_WITH_NOTE : RESERVE) + (note ? estimateTokens(note) + 1 : 0);
	const out = new Out(maxTokens, reserve);
	const files = new Set(entries.map((e) => e.symbol.path));
	out.add(`Changing ${s.kind} ${s.qualifiedName} may affect ${entries.length} symbol(s) in ${files.size} file(s):`);
	const shown = renderList(
		out,
		sorted,
		page,
		(e) =>
			`    :${e.symbol.startLine}  ${e.symbol.kind} ${e.symbol.qualifiedName}  #${e.symbol.id}${e.resolution === "exact" ? "" : `  [${e.resolution}]`}`,
		(e) => `${e.depth === 1 ? "direct" : `depth ${e.depth}`}  ${e.symbol.path}`,
	);
	inferredNote(out, sorted.slice(page.offset, shown));
	out.add(...notes);
	alsoMatches(out, lookup);
	return out.toString();
}

/** Compact bounded summary lines for `affected`, reusable by change-review reports (#36). */
export function formatAffectedSummary(result: AffectedResult): string[] {
	const preview = (list: string[], max = 5) =>
		list.length <= max ? list.join(", ") : `${list.slice(0, max).join(", ")} (+${list.length - max} more)`;
	const lines: string[] = [];
	if (result.files.length > 0) {
		lines.push(
			`Affected by ${result.files.length} indexed file(s) (${preview(result.files)}):`,
			`  dependents: ${result.dependents.length} exact, ${result.inferredDependents.length} inferred` +
				` · candidate tests: ${result.tests.length} exact, ${result.inferredTests.length} inferred` +
				` · shared setup: ${result.sharedSetup.length}` +
				` · unsupported/fallback: ${result.fallbacks.length}`,
		);
	} else {
		lines.push("No indexed files matched the input paths.");
	}
	if (result.missing.length > 0) {
		lines.push(
			`  missing/unindexed (${result.missing.length}): ${preview(result.missing)} — missing or deleted files never imply safe test omission.`,
		);
	}
	return lines;
}

export function formatAffected(
	result: AffectedResult,
	possible: PossibleCallerSummary,
	page: Page,
	maxTokens: number,
): string {
	const render = (note: string | undefined) => affectedAnswer(result, note, page, maxTokens);
	if (!possible.total) return render(undefined);
	const inTests = possible.inTests ? ` (${possible.inTests} in files with tests)` : "";
	const total = `  possible callers: ${possible.total}`;
	const count = `${total}${inTests}`;
	// The total is never dropped; how to list them and how many are in tests are, when they do not fit.
	return fitted(
		[
			`${count}, ambiguous: not counted or followed. List them: ${listWith(possible)}`,
			`${count}; raise maxTokens`,
			count,
			total,
		],
		maxTokens,
		render,
	);
}

function affectedAnswer(
	result: AffectedResult,
	/** The line about ambiguous calls left out, if any. */
	possible: string | undefined,
	page: Page,
	maxTokens: number,
): string {
	const out = new Out(maxTokens).add(...formatAffectedSummary(result));
	if (possible) out.add(possible);

	type Row = { section: string; text: string };
	const rows: Row[] = [];
	const reason = (depth: number, via: SymbolInfo, seed: SymbolInfo, line: number, inferred: boolean) => {
		const prefix = inferred ? "inferred " : "";
		if (depth === 1) return `${prefix}direct reference to ${via.qualifiedName} at :${line}`;
		return `${prefix}depth ${depth} via ${via.qualifiedName} → ${seed.qualifiedName}`;
	};

	for (const d of result.dependents) {
		rows.push({
			section: "\nDependents (exact):",
			text: `  ${d.symbol.path}:${d.symbol.startLine}  ${d.symbol.kind} ${d.symbol.qualifiedName}  #${d.symbol.id}  (${reason(d.depth, d.via, d.seed, d.line, false)})`,
		});
	}
	for (const t of result.tests) {
		rows.push({
			section: "\nCandidate tests (exact):",
			text: `  ${t.test.path}:${t.test.startLine}  test ${t.test.qualifiedName}  #${t.test.id}  (${reason(t.depth, t.via, t.seed, t.line, false)})`,
		});
	}
	for (const d of result.inferredDependents) {
		rows.push({
			section: "\nInferred paths [inferred]:",
			text: `  ${d.symbol.path}:${d.symbol.startLine}  ${d.symbol.kind} ${d.symbol.qualifiedName}  #${d.symbol.id}  [inferred] (${reason(d.depth, d.via, d.seed, d.line, true)})`,
		});
	}
	for (const t of result.inferredTests) {
		rows.push({
			section: "\nInferred paths [inferred]:",
			text: `  ${t.test.path}:${t.test.startLine}  test ${t.test.qualifiedName}  #${t.test.id}  [inferred] (${reason(t.depth, t.via, t.seed, t.line, true)})`,
		});
	}
	for (const s of result.sharedSetup) {
		const who = s.hook ? `${s.hook.kind} ${s.hook.qualifiedName}  #${s.hook.id}` : "(file-level setup)";
		const inferred = s.resolution !== "exact";
		const tag = inferred ? "  [inferred]" : "";
		const scopeLabel = s.scope === "suite" && s.suite ? `suite ${s.suite.qualifiedName}` : "file scope";
		rows.push({
			section: "\nShared setup (uncertain — execution not asserted):",
			text: `  ${s.path}:${s.line}  ${who}${tag}  (${scopeLabel}, ${s.candidateTests.length} candidate test(s); ${reason(s.depth, s.via, s.seed, s.line, inferred)})`,
		});
	}
	for (const f of result.fallbacks) {
		const fb = f.fallback;
		const range = fb.startLine === fb.endLine ? `${fb.startLine}` : `${fb.startLine}-${fb.endLine}`;
		const suiteNote = fb.suite ? `, suite ${fb.suite.qualifiedName}` : "";
		const inferred = f.resolution !== "exact";
		const tag = inferred ? "  [inferred]" : "";
		rows.push({
			section: "\nUnsupported / dynamic test fallbacks:",
			text: `  ${fb.path}:${range}  ${fb.reason} (${fb.runner}, ${fb.kind}${suiteNote})${tag}  (${reason(f.depth, f.via, f.seed, f.line, inferred)})`,
		});
	}

	if (rows.length === 0) {
		if (result.files.length > 0) {
			out.add(
				"",
				`No ${possible ? "resolved static reference" : "static references"} found for the indexed file(s). No static path does not imply tests can be skipped.`,
			);
		}
		return out.toString();
	}

	renderList(
		out,
		rows,
		page,
		(r) => r.text,
		(r) => r.section,
	);
	out.fit("\nStatic reachability only (not runtime coverage); never omit tests solely on a missing path.");
	return out.toString();
}

export function formatTrace(
	from: SymbolInfo,
	to: SymbolInfo,
	steps: TraceStep[] | undefined,
	/** Only asked for when there is no path. */
	ambiguous: AmbiguousCallees | undefined,
	maxDepth: number,
): string {
	if (!steps) {
		const none = `path from ${from.qualifiedName} to ${to.qualifiedName} within ${maxDepth} hops.`;
		if (!ambiguous?.total) return `No reference ${none}`;
		return `No resolved reference ${none}\n${ambiguousCalleesNote(from, ambiguous)}`;
	}
	const lines = [
		`Static reference path from ${from.qualifiedName} to ${to.qualifiedName} (${steps.length - 1} hop(s)):`,
	];
	steps.forEach((step, i) => {
		const source = step.caller ?? step.symbol;
		const via = source.id === step.symbol.id ? "" : ` via ${source.qualifiedName}`;
		const at = step.line === null ? "" : `  → next${via} at ${source.path}:${step.line}`;
		lines.push(`  ${i + 1}. ${symbolLine(step.symbol)}${at}`);
	});
	return lines.join("\n");
}

export function formatContext(task: string, entries: ContextEntry[], maxTokens: number): string {
	if (entries.length === 0)
		return `No indexed symbols relate to "${task}". Try astrograph_search with a specific name.`;
	const out = new Out(maxTokens).add(`Context for "${task}" — ${entries.length} symbol(s), most relevant first:`);
	// Reserve the actual size of every remaining heading before spending on source.
	const headings = entries.map(
		({ symbol }) => `\n## ${symbolLine(symbol)}  (lines ${symbol.startLine}-${symbol.endLine})`,
	);
	const costs = headings.map((h) => estimateTokens(h) + 1);
	let remaining = costs.reduce((a, b) => a + b, 0);
	let omitted = 0;
	for (const [i, entry] of entries.entries()) {
		const heading = headings[i] ?? "";
		remaining -= costs[i] ?? 0;
		if (!out.fit(heading)) {
			omitted++;
			continue;
		}
		const detail = (text: string) => estimateTokens(text) + 1 + remaining <= out.left && out.fit(text);
		if (entry.callers.length) detail(`called by: ${entry.callers.join(", ")}`);
		if (entry.callees.length) detail(`calls: ${entry.callees.join(", ")}`);
		const room = out.left - remaining;
		if (entry.code && room > 40 && detail(codeBlock(entry.symbol, entry.code, room - 40))) continue;
		if (entry.code) detail(`Source omitted (budget). Use astrograph_node #${entry.symbol.id}`);
		detail(`signature: ${entry.symbol.signature}`);
	}
	if (omitted) out.add(`Budget reached … and ${omitted} more; raise maxTokens.`);
	return out.toString();
}

export function formatExplore(query: string, files: ExploreFile[], maxTokens: number): string {
	if (files.length === 0) return `No indexed symbols match "${query}".`;
	const out = new Out(maxTokens).add(`Source for "${query}" across ${files.length} file(s):`);
	const skipped: SymbolInfo[] = [];
	for (const file of files) {
		let printedHeader = false;
		for (const block of file.blocks) {
			const header = printedHeader ? "" : `\n# ${file.path}\n`;
			const room = out.left - estimateTokens(header) - 20;
			if (
				room >= 120 &&
				out.fit(
					`${header}${block.symbol.kind} ${block.symbol.qualifiedName}  #${block.symbol.id}\n${codeBlock(block.symbol, block.code, room)}`,
				)
			) {
				printedHeader = true;
			} else {
				skipped.push(block.symbol);
			}
		}
	}
	if (skipped.length > 0) {
		out.add(
			"",
			`${skipped.length} more matching symbol(s) without source (budget reached; raise maxTokens or narrow the query):`,
		);
		listSymbols(out, skipped);
	}
	return out.toString();
}

/** One line per symbol while the budget lasts; the rest is only counted. */
function listSymbols(out: Out, symbols: SymbolInfo[]): void {
	let shown = 0;
	for (const s of symbols) {
		if (!out.fit(`  ${symbolLine(s)}`)) break;
		shown++;
	}
	if (shown < symbols.length) out.add(`  … and ${symbols.length - shown} more`);
}

function outlineLine(s: SymbolInfo, depth: number): string {
	const range = s.startLine === s.endLine ? `${s.startLine}` : `${s.startLine}-${s.endLine}`;
	return `${"  ".repeat(depth)}${range.padEnd(9)} ${s.kind.padEnd(9)} ${s.signature}  #${s.id}`;
}

/** Signatures and line ranges, no bodies: what is in a file, directory or class. */
export function formatOutline(
	target: string,
	groups: { path: string; lines: number; symbols: SymbolInfo[] }[],
	maxTokens: number,
): string {
	if (groups.length === 0) return `Nothing indexed matches "${target}". Try astrograph_files to list indexed paths.`;
	const out = new Out(maxTokens);
	const many = groups.length > 1;
	if (many) out.add(`${groups.length} files under "${target}" (top-level symbols only; outline one file for members):`);
	let shownFiles = 0;
	for (const group of groups) {
		const symbols = group.symbols;
		const depthOf = depthMap(symbols);
		const visible = many ? symbols.filter((s) => s.parentId === null) : symbols;
		const memberCount = symbols.length - visible.length;
		const header = `${many ? "\n" : ""}${group.path} — ${group.lines} lines${memberCount ? `, ${memberCount} members hidden` : ""}`;
		if (!out.fit(header)) break;
		shownFiles++;
		renderList(
			out,
			visible,
			{ offset: 0, limit: visible.length },
			(s) => `  ${outlineLine(s, depthOf.get(s.id) ?? 0)}`,
			undefined,
			"budget reached; outline a single class (#id) or raise maxTokens",
		);
		if (visible.length === 0) out.add("  (no symbols)");
	}
	if (shownFiles < groups.length) {
		out.add(
			`… ${groups.length - shownFiles} more file(s); budget reached. Outline a narrower path or raise maxTokens.`,
		);
	}
	return out.toString();
}

function depthMap(symbols: SymbolInfo[]): Map<number, number> {
	const byId = new Map(symbols.map((s) => [s.id, s]));
	const depth = new Map<number, number>();
	for (const s of symbols) {
		let d = 0;
		for (let p = s.parentId; p !== null && d < 5; p = byId.get(p)?.parentId ?? null) d++;
		depth.set(s.id, d);
	}
	return depth;
}

export function formatFiles(
	files: FileInfo[],
	format: "tree" | "flat" | "grouped",
	maxDepth: number | undefined,
	page: Page,
	maxTokens: number,
): string {
	if (files.length === 0) return "No indexed files match.";
	const out = new Out(maxTokens).add(`${files.length} indexed file(s):`);
	const describe = (f: FileInfo) =>
		`${f.symbols} symbols, ${f.lines} lines${f.error ? `, parse error: ${f.error}` : ""}`;
	if (format === "flat") {
		renderList(out, files, page, (f) => `  ${f.path}  (${describe(f)})`);
	} else if (format === "grouped") {
		const sorted = [...files].sort((a, b) => a.lang.localeCompare(b.lang) || a.path.localeCompare(b.path));
		renderList(
			out,
			sorted,
			page,
			(f) => `  ${f.path}  (${describe(f)})`,
			(f) => f.lang,
		);
	} else {
		// Tree: directory lines are emitted with the first file below them.
		let previous: string[] = [];
		const lines = files.map((f) => {
			const parts = f.path.split("/");
			const dirs = parts.slice(0, -1);
			let common = 0;
			while (common < dirs.length && dirs[common] === previous[common]) common++;
			previous = dirs;
			const text: string[] = [];
			for (let i = common; i < dirs.length; i++) {
				if (maxDepth === undefined || i < maxDepth) text.push(`${"  ".repeat(i + 1)}${dirs[i]}/`);
			}
			if (maxDepth === undefined || dirs.length < maxDepth) {
				text.push(`${"  ".repeat(dirs.length + 1)}${parts.at(-1)}  (${describe(f)})`);
			}
			return text.join("\n");
		});
		renderList(
			out,
			lines.filter((l) => l !== ""),
			page,
			(l) => l,
		);
	}
	return out.toString();
}

export function formatStatus(status: Status): string {
	const total = Object.values(status.resolution).reduce((a, b) => a + b, 0);
	const pct = (n: number | undefined) => (total ? `${Math.round(((n ?? 0) / total) * 100)}%` : "0%");
	const lines = [
		`root: ${status.root}`,
		`files: ${status.files} (${
			Object.entries(status.languages)
				.map(([l, n]) => `${l} ${n}`)
				.join(", ") || "none"
		})`,
		`symbols: ${status.symbols}`,
		`references: ${status.refs}`,
		`  linked to a project symbol: ${pct((status.resolution.exact ?? 0) + (status.resolution.inferred ?? 0))}` +
			` (exact ${status.resolution.exact ?? 0}, inferred by name ${status.resolution.inferred ?? 0})`,
		`  leave the project (libraries, builtins): ${pct(status.resolution.external)}`,
		`  unknown target: ${pct((status.resolution.ambiguous ?? 0) + (status.resolution.unresolved ?? 0))}` +
			` (ambiguous ${status.resolution.ambiguous ?? 0}, unresolved ${status.resolution.unresolved ?? 0})`,
		`last sync: ${status.lastSync ?? "never"}`,
	];
	if (status.failed.length > 0) {
		lines.push(
			`files that failed to parse (${status.failed.length}):`,
			...status.failed.map((f) => `  ${f.path}: ${f.error}`),
		);
	}
	return lines.join("\n");
}

/** What the header and the notes may take, with some room for a result. */
const MIN_DOCUMENTS_BUDGET = 200;
/** Characters of text that make a result useful. With less room it waits for the next page. */
const MIN_EXCERPT = 160;
const MAX_HEADINGS = 120;

export function formatDocuments(
	search: DocumentSearch,
	page: { limit: number; after?: string },
	maxTokens: number,
): string {
	if (maxTokens < MIN_DOCUMENTS_BUDGET) {
		throw new DocumentsError(`docs needs a maxTokens of at least ${MIN_DOCUMENTS_BUDGET}`);
	}
	const { hits, within, tracked, candidates } = search;
	const token = page.after === undefined ? undefined : /^([1-9]\d{0,8})-[0-9a-f]{8}$/.exec(page.after);
	if (token === null) throw new DocumentsError(`"${page.after}" does not continue a list; copy \`after\` from its end`);
	const place = within ? ` in \`${shorten(within, 80)}\`` : "";
	if (candidates === 0) {
		const elsewhere = tracked > 0 ? `; there are ${tracked} elsewhere in the project` : "";
		return `No tracked Markdown or MDX file${place}${elsewhere}.`;
	}
	if (!search.searchable) return "Nothing to search for: the queries only have words that are in every text.";

	const refused = [...search.refused].sort(([a], [b]) => (a < b ? -1 : 1));
	const unread = refused.reduce((sum, [, count]) => sum + count, 0);
	const note =
		unread > 0 ? `Not read: ${unread} (${refused.map(([reason, count]) => `${reason}: ${count}`).join(", ")}).` : "";
	const out = new Out(maxTokens);
	if (note) out.reserve += estimateTokens(note) + 1;
	const documents = (count: number) => `${count} document${count === 1 ? "" : "s"}`;
	if (unread === candidates) {
		out.add(`None of the ${candidates} tracked Markdown and MDX files${place} could be read.`);
	} else if (hits.length === 0) {
		out.add(`No block in ${documents(candidates - unread)}${place} has any of these words.`);
	} else {
		const offset = Number(token?.[1] ?? 0);
		const unchanged = offset <= hits.length && page.after === (offset ? continuation(hits, offset) : undefined);
		if (!unchanged) out.add("The results before this page changed since the last call, so the list starts again:");
		const start = unchanged ? offset : 0;
		if (start === hits.length) {
			out.add(`All ${start} matching blocks were already shown; there are no more.`);
			if (note) out.add(note);
			return out.toString();
		}
		const sources = new Set(hits.map(({ document }) => document.id)).size;
		out.add(`${hits.length} block${hits.length === 1 ? "" : "s"} in ${documents(sources)}${place}, best first:`);
		let number = start;
		const last = Math.min(hits.length, start + page.limit);
		renderList(
			out,
			hits,
			{ offset: start, limit: page.limit, next: (shown) => `after=${continuation(hits, shown)}` },
			(hit) => {
				// What a short block leaves goes to the ones after it.
				const share = Math.floor(out.left / (last - number)) - 1;
				// The first one is cut as much as needed: on the next page it would have no more room.
				const most = number === start ? out.left - 1 : Number.POSITIVE_INFINITY;
				number++;
				return documentHit(number, hit, share * 4, most * 4, search.weigh);
			},
		);
	}
	if (note) out.add(note);
	return out.toString();
}

/**
 * Where a result is, its citation, and what fits of its text in `share` characters. A long path takes
 * more than its share, up to `most`, so that some text is shown.
 */
function documentHit(
	number: number,
	hit: DocumentHit,
	share: number,
	most: number,
	weigh: (text: string) => number,
): string {
	const { document, block } = hit;
	const { start, end } = block;
	const place = `${number}. ${document.id}:${start === end ? start : `${start}-${end}`}`;
	const citation = formatCitation(cite(document, block));
	const total = end - start + 1;
	// The longest note there can be, "part of 1 line" or "11 of 12 lines", and two line breaks.
	const cutNote = `  [cut: ${total} part of ${total} lines]`.length;
	const fixed = place.length + citation.length + cutNote + 2;
	const free = Math.min(most, Math.max(share, fixed + MAX_HEADINGS + MIN_EXCERPT)) - fixed;

	const headings = hit.headings.map((heading) => heading.replace(/\s+/g, " ").trim());
	let above = headings.join(" > ");
	if (headings.length > 1 && above.length > MAX_HEADINGS) above = `… > ${headings.at(-1)}`;
	const forHeadings = Math.min(MAX_HEADINGS, Math.floor(free / 2) - 2);
	above = above && forHeadings > 1 ? `  ${shorten(above, forHeadings)}` : "";
	const { text, cut } = excerpt(document.lines, start, end, free - above.length, weigh);
	return `${place}${above}${cut ? `  [cut: ${cut}]` : ""}\n${citation}${text && `\n${text}`}`;
}

/**
 * The number of results already shown and a digest of them: if they are still the first, nothing is
 * skipped or repeated. Blocks with the same headings and text are told apart by how many there are, not by
 * their lines, which move with any edit above.
 */
function continuation(hits: DocumentHit[], shown: number): string {
	const context = ({ document, headings }: DocumentHit) => JSON.stringify([document.id, headings]);
	const digest = ({ document, block }: DocumentHit) => spanDigest(document.lines, block.start, block.end).digest;
	const twins = new Map(hits.slice(0, shown).map((hit) => [context(hit), new Map<string, number>()]));
	for (const hit of hits) {
		const counts = twins.get(context(hit));
		if (counts) counts.set(digest(hit), (counts.get(digest(hit)) ?? 0) + 1);
	}
	const hash = createHash("sha256");
	for (const hit of hits.slice(0, shown)) {
		hash.update(JSON.stringify([context(hit), digest(hit), twins.get(context(hit))?.get(digest(hit))]));
	}
	return `${shown}-${hash.digest("hex").slice(0, 8)}`;
}

/** Banner appended to every MCP answer: its own cost and, if it came from the index, how fresh that is. */
export function formatFooter(text: string, status?: Pick<Status, "files" | "failed" | "lastSync">): string {
	const tokens = estimateTokens(text);
	const cost = tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : `${tokens}`;
	if (!status) return `\n\n— ≈${cost} tokens`;
	const failed = status.failed.length > 0 ? ` · ${status.failed.length} failed to parse` : "";
	return `\n\n— ≈${cost} tokens · ${status.files} files indexed, synced ${ago(status.lastSync)}${failed}`;
}

function ago(iso: string | undefined): string {
	if (!iso) return "never";
	const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
	if (seconds < 60) return `${seconds}s ago`;
	if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
	return `${Math.round(seconds / 3600)}h ago`;
}

/**
 * A fenced code block with source line numbers, cut to `maxTokens`. The cut
 * says which lines are missing, so a follow-up read can target them.
 */
export function codeBlock(s: SymbolInfo, code: string, maxTokens: number): string {
	const lang = s.lang === "php" ? "php" : s.lang === "javascript" ? "js" : "ts";
	const lines = code.split("\n");
	const width = String(s.startLine + lines.length - 1).length;
	const numbered: string[] = [];
	let used = 0;
	for (let i = 0; i < lines.length; i++) {
		const line = `${String(s.startLine + i).padStart(width)}│ ${lines[i]}`;
		used += estimateTokens(line) + 1;
		if (used > maxTokens && numbered.length > 0) {
			const from = s.startLine + i;
			numbered.push(
				`… lines ${from}-${s.startLine + lines.length - 1} not shown (budget); read them directly or raise maxTokens`,
			);
			break;
		}
		numbered.push(line);
	}
	return `\`\`\`${lang}\n${numbered.join("\n")}\n\`\`\``;
}
