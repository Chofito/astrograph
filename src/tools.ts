import type { Graph, Lookup, SymbolInfo } from "./core";
import { searchDocuments } from "./docs/search";
import { openWorkingTree } from "./docs/worktree";
import {
	formatAffected,
	formatCallees,
	formatCallers,
	formatContext,
	formatDocuments,
	formatExplore,
	formatFiles,
	formatImpact,
	formatNode,
	formatNotFound,
	formatOutline,
	formatSearch,
	formatStatus,
	formatTrace,
	type Page,
	possibleOffset,
} from "./format";
import { queryRules, TARGET_KINDS, type TargetKind, VIEWS, type View } from "./spec";

export interface Param {
	type: "string" | "number" | "boolean" | "string[]";
	description: string;
	required?: boolean;
	enum?: string[];
	/** CLI: filled from positional arguments ("rest" joins all remaining words, or keeps an array for string[]). */
	positional?: true | "rest";
}

export type Args = Record<string, string | number | boolean | string[] | undefined>;

interface ToolInfo {
	/** CLI command name; the MCP tool is `astrograph_<name>`. */
	name: string;
	title: string;
	description: string;
	params: Record<string, Param>;
	/** Sync before every call, not at most every 2 s: the answer names the exact revision it describes. */
	alwaysSync?: boolean;
}

/** Answers from the index, which is synced first, or only from the files of the project. */
export type Tool = ToolInfo &
	(
		| { indexless?: undefined; run(graph: Graph, args: Args): string }
		| { indexless: true; run(project: { root: string }, args: Args): string }
	);

const KINDS = [
	"class",
	"interface",
	"trait",
	"enum",
	"type",
	"function",
	"method",
	"property",
	"constant",
	"variable",
	"suite",
	"test",
	"hook",
];
const LANGS = ["typescript", "tsx", "javascript", "php"];

const symbolParam = (description: string): Param => ({
	type: "string",
	description: `${description} Name, qualified name (Class.method, App\\Foo::bar), path:name, or #id.`,
	required: true,
	positional: true,
});

/** Every tool answers within a token budget and says what it left out. */
const budget = (fallback: number): Param => ({
	type: "number",
	description: `Approximate token budget for the answer. Default ${fallback}. Anything cut is listed with how to get it.`,
});

const paging = (defaultLimit: number): Record<string, Param> => ({
	limit: { type: "number", description: `Maximum items. Default ${defaultLimit}.` },
	offset: { type: "number", description: "Skip this many items (continue a cut list). Default 0." },
});

/** Runs `fn` on the looked-up symbol, or explains why nothing matched. */
function withSymbol(graph: Graph, ref: string, fn: (lookup: Lookup & { symbol: SymbolInfo }) => string): string {
	const lookup = graph.lookup(ref);
	if (!lookup.symbol) return formatNotFound(ref, lookup);
	return fn(lookup as Lookup & { symbol: SymbolInfo });
}

const str = (v: Args[string]) => (v === undefined ? undefined : String(v));
const num = (v: Args[string], fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const page = (a: Args, defaultLimit: number): Page => ({
	offset: Math.max(0, num(a.offset, 0)),
	limit: Math.max(1, num(a.limit, defaultLimit)),
});

export const TOOLS: Tool[] = [
	{
		name: "context",
		title: "Astrograph Context",
		description:
			"Start here for 'how does X work': the symbols most related to a task, with callers, callees and line-numbered source, fitted to a token budget.",
		params: {
			task: {
				type: "string",
				description: "Task or question in natural language.",
				required: true,
				positional: "rest",
			},
			maxSymbols: { type: "number", description: "Maximum symbols. Default 8." },
			includeCode: { type: "boolean", description: "Include source. Default true." },
			maxTokens: budget(6000),
		},
		run: (graph, a) => {
			const task = String(a.task);
			const entries = graph.context({ task, maxSymbols: num(a.maxSymbols, 8), includeCode: a.includeCode !== false });
			return formatContext(task, entries, num(a.maxTokens, 6000));
		},
	},
	{
		name: "outline",
		title: "Astrograph Outline",
		description:
			"Read this before opening a file: signatures and line ranges of everything in a file, a directory (top-level only) or a class, without bodies.",
		params: {
			target: {
				type: "string",
				description: "File path (or unique suffix like repo.ts), directory, or class/interface symbol.",
				required: true,
				positional: true,
			},
			maxTokens: budget(3000),
		},
		run: (graph, a) => {
			const target = String(a.target);
			const maxTokens = num(a.maxTokens, 3000);
			const files = target.startsWith("#") ? [] : graph.matchFiles(target);
			if (files.length > 0) {
				// Lazy: a directory outline stops reading files once the budget is spent.
				const groups = files.map((f) => ({
					path: f.path,
					lines: f.lines,
					get symbols() {
						return graph.fileSymbols(f.path);
					},
				}));
				return formatOutline(target, groups, maxTokens);
			}
			return withSymbol(graph, target, ({ symbol }) => {
				const inside = graph
					.fileSymbols(symbol.path)
					.filter((s) => s.startLine >= symbol.startLine && s.endLine <= symbol.endLine);
				return formatOutline(
					target,
					[
						{
							path: `${symbol.path} (${symbol.kind} ${symbol.qualifiedName})`,
							lines: symbol.endLine - symbol.startLine + 1,
							symbols: inside,
						},
					],
					maxTokens,
				);
			});
		},
	},
	{
		name: "search",
		title: "Astrograph Search",
		description: "Find symbols by (part of) their name across the indexed project.",
		params: {
			query: { type: "string", description: "Name or part of a name.", required: true, positional: true },
			kind: { type: "string", description: "Only this symbol kind.", enum: KINDS },
			lang: { type: "string", description: "Only this language.", enum: LANGS },
			...paging(20),
			maxTokens: budget(1500),
		},
		run: (graph, a) => {
			const query = String(a.query);
			const results = graph.search({ query, kind: str(a.kind), lang: str(a.lang), limit: 1000 });
			return formatSearch(query, results, page(a, 20), num(a.maxTokens, 1500));
		},
	},
	{
		name: "node",
		title: "Astrograph Node",
		description: "One symbol: location, signature, members, reference counts and optionally its line-numbered source.",
		params: {
			symbol: symbolParam("Symbol to show."),
			includeCode: { type: "boolean", description: "Include source. Default false." },
			maxTokens: budget(4000),
		},
		run: (graph, a) =>
			withSymbol(graph, String(a.symbol), (lookup) =>
				formatNode(
					lookup,
					{
						parent: graph.parent(lookup.symbol),
						members: graph.members(lookup.symbol),
						callers: graph.callers(lookup.symbol, 10_000).length,
						possible: graph.possibleCallers(lookup.symbol).total,
						callees: graph.callees(lookup.symbol, { limit: 10_000 }).length,
						code: a.includeCode === true ? graph.code(lookup.symbol) : undefined,
					},
					num(a.maxTokens, 4000),
				),
			),
	},
	{
		name: "callers",
		title: "Astrograph Callers",
		description: "The code that calls, instantiates, extends or renders a symbol, grouped by file.",
		params: {
			symbol: symbolParam("Target symbol."),
			...paging(50),
			maxTokens: budget(2000),
		},
		run: (graph, a) =>
			withSymbol(graph, String(a.symbol), (lookup) => {
				const references = graph.callers(lookup.symbol, 5000);
				const window = page(a, 50);
				const offset = possibleOffset(references.length, window);
				const possible = graph.possibleCallers(lookup.symbol, offset, window.limit);
				return formatCallers(lookup, references, possible, window, num(a.maxTokens, 2000));
			}),
	},
	{
		name: "callees",
		title: "Astrograph Callees",
		description: "The symbols a symbol calls (for a class: what its members call).",
		params: {
			symbol: symbolParam("Source symbol."),
			includeExternal: {
				type: "boolean",
				description: "Also list calls that leave the project or could not be resolved. Default false.",
			},
			...paging(50),
			maxTokens: budget(2000),
		},
		run: (graph, a) =>
			withSymbol(graph, String(a.symbol), (lookup) => {
				const edges = graph.callees(lookup.symbol, { limit: 5000, includeExternal: a.includeExternal === true });
				// With `includeExternal` the ambiguous calls are among the edges.
				const ambiguous =
					edges.length === 0 && a.includeExternal !== true ? graph.ambiguousCallees(lookup.symbol) : undefined;
				return formatCallees(lookup, edges, ambiguous, page(a, 50), num(a.maxTokens, 2000));
			}),
	},
	{
		name: "impact",
		title: "Astrograph Impact",
		description: "Before editing: everything that transitively depends on a symbol, by depth and file.",
		params: {
			symbol: symbolParam("Symbol you plan to change."),
			depth: { type: "number", description: "Reverse traversal depth. Default 2." },
			...paging(100),
			maxTokens: budget(2500),
		},
		run: (graph, a) =>
			withSymbol(graph, String(a.symbol), (lookup) =>
				formatImpact(
					lookup,
					graph.impact(lookup.symbol, num(a.depth, 2)),
					graph.possibleCallers(lookup.symbol),
					graph.possibleMemberCallers(lookup.symbol),
					page(a, 100),
					num(a.maxTokens, 2500),
				),
			),
	},
	{
		name: "affected",
		title: "Astrograph Affected",
		description:
			"Before review: deduplicated dependents, candidate tests, shared setup and fallbacks affected by changed files. Static reachability only; never implies safe test omission.",
		params: {
			files: {
				type: "string[]",
				description: "Changed file paths (one or more).",
				required: true,
				positional: "rest",
			},
			depth: { type: "number", description: "Reverse traversal depth. Default 3." },
			...paging(100),
			maxTokens: budget(2500),
		},
		run: (graph, a) => {
			const files = Array.isArray(a.files)
				? a.files
				: a.files !== undefined
					? String(a.files).split(/\s+/).filter(Boolean)
					: [];
			const result = graph.affected(files, { depth: num(a.depth, 3) });
			const possible = graph.possibleCallersOfFiles(result.files);
			return formatAffected(result, possible, page(a, 100), num(a.maxTokens, 2500));
		},
	},
	{
		name: "rules",
		title: "Astrograph Rules",
		description:
			"Before editing: the approved rules that govern a rule ID, operation or mapped symbol, what was observed at this revision and what is unverified. Summaries first; one resume handle continues or expands them, also in a new session.",
		alwaysSync: true,
		params: {
			target: {
				type: "string",
				description: "Rule ID, operation ID, or symbol (path:qualifiedName). Required unless resume is given.",
				positional: true,
			},
			spec: { type: "string", description: "Rule spec YAML, relative to the project root." },
			bindings: { type: "string", description: "Operation bindings YAML. Required for a symbol target." },
			evidence: { type: "string", description: "Observations file. Without it every case is reported missing." },
			kind: { type: "string", description: "What target names, when it is ambiguous.", enum: [...TARGET_KINDS] },
			resume: { type: "string", description: "Handle from an earlier answer; replaces every parameter above." },
			item: { type: "number", description: "Expand only this numbered entry." },
			view: {
				type: "string",
				description: "cases (inputs, expected, observed), logs or code. Default summary.",
				enum: [...VIEWS],
			},
			offset: { type: "number", description: "Start at this row instead of where the handle continues." },
			maxTokens: budget(1500),
		},
		run: (graph, a) =>
			queryRules(graph, {
				target: str(a.target),
				kind: str(a.kind) as TargetKind | undefined,
				spec: str(a.spec),
				bindings: str(a.bindings),
				evidence: str(a.evidence),
				resume: str(a.resume),
				view: str(a.view) as View | undefined,
				item: a.item as number | undefined,
				offset: a.offset as number | undefined,
				maxTokens: num(a.maxTokens, 1500),
			}),
	},
	{
		name: "docs",
		title: "Astrograph Docs",
		description:
			"Search the project's tracked Markdown and MDX (decisions, guides) by words: ranked excerpts, each with a citation. Send 2–4 short queries of keywords and likely identifiers, in English unless the documents are not.",
		indexless: true,
		params: {
			queries: {
				type: "string[]",
				description: "1–5 short queries. A block that several of them find ranks higher.",
				required: true,
				positional: "rest",
			},
			in: { type: "string", description: "Only this file or folder, relative to the project root." },
			limit: { type: "number", description: "Maximum results. Default 5." },
			after: { type: "string", description: "Continue a cut list: copy it from the end of the last answer." },
			maxTokens: budget(1000),
		},
		run: ({ root }, a) => {
			const search = searchDocuments(openWorkingTree(root), a.queries as string[], str(a.in));
			return formatDocuments(search, { limit: page(a, 5).limit, after: str(a.after) }, num(a.maxTokens, 1000));
		},
	},
	{
		name: "trace",
		title: "Astrograph Trace",
		description: "Find the shortest reference path and show where each hop starts, including class members.",
		params: {
			from: { type: "string", description: "Starting symbol.", required: true, positional: true },
			to: { type: "string", description: "Destination symbol.", required: true, positional: true },
			maxDepth: { type: "number", description: "Maximum hops. Default 6." },
		},
		run: (graph, a) => {
			const maxDepth = num(a.maxDepth, 6);
			return withSymbol(graph, String(a.from), (from) =>
				withSymbol(graph, String(a.to), (to) => {
					const steps = graph.trace(from.symbol, to.symbol, maxDepth);
					const ambiguous = steps ? undefined : graph.ambiguousCallees(from.symbol);
					return formatTrace(from.symbol, to.symbol, steps, ambiguous, maxDepth);
				}),
			);
		},
	},
	{
		name: "explore",
		title: "Astrograph Explore",
		description: "Line-numbered source for every symbol matching a bag of names or terms, grouped by file.",
		params: {
			query: {
				type: "string",
				description: "Symbol names or terms, space separated.",
				required: true,
				positional: "rest",
			},
			maxFiles: { type: "number", description: "Maximum files. Default 12." },
			maxTokens: budget(6000),
		},
		run: (graph, a) => {
			const query = String(a.query);
			return formatExplore(query, graph.explore({ query, maxFiles: num(a.maxFiles, 12) }), num(a.maxTokens, 6000));
		},
	},
	{
		name: "files",
		title: "Astrograph Files",
		description: "Indexed files with symbol counts and parse errors.",
		params: {
			path: { type: "string", description: "Only files under this directory.", positional: true },
			pattern: { type: "string", description: "Only files matching this glob, e.g. **/*.php." },
			format: { type: "string", description: "Output shape. Default tree.", enum: ["tree", "flat", "grouped"] },
			maxDepth: { type: "number", description: "Maximum tree depth." },
			...paging(500),
			maxTokens: budget(2500),
		},
		run: (graph, a) =>
			formatFiles(
				graph.files({ path: str(a.path), pattern: str(a.pattern) }),
				(str(a.format) as "tree" | "flat" | "grouped" | undefined) ?? "tree",
				typeof a.maxDepth === "number" ? a.maxDepth : undefined,
				page(a, 500),
				num(a.maxTokens, 2500),
			),
	},
	{
		name: "status",
		title: "Astrograph Status",
		description: "Index health: file and symbol counts, how many references resolved, parse failures.",
		params: {},
		run: (graph) => formatStatus(graph.status()),
	},
];

export function getTool(name: string): Tool | undefined {
	return TOOLS.find((t) => t.name === name);
}
