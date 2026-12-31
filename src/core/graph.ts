import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getMeta } from "./db";
import type { TestFallbackKind, TestFallbackReason } from "./extract/types";
import { isNameCandidate, type Resolution } from "./link";

export interface SymbolInfo {
	id: number;
	name: string;
	qualifiedName: string;
	kind: string;
	path: string;
	lang: string;
	startLine: number;
	endLine: number;
	signature: string;
	exported: boolean;
	/** Enclosing class/interface, or null for top-level symbols. */
	parentId: number | null;
}

export interface Edge {
	/** The other end of the edge; null when the reference sits in file-level code. */
	symbol: SymbolInfo | null;
	/** Unresolved or external target name (callees only). */
	name: string;
	path: string;
	line: number;
	kind: string;
	resolution: Resolution;
}

/** Ambiguous references that may target a symbol or another one of its name. */
export interface PossibleCallers {
	total: number;
	/** How many of them are calls; the rest instantiate, extend, render or name a type. */
	calls: number;
	/** The requested page, empty when only the counts were asked for. */
	edges: Edge[];
}

/** Ambiguous references left out of an answer about several symbols at once. */
export interface PossibleCallerSummary {
	total: number;
	/** How many of them are calls. */
	calls: number;
	/** How many sit in a file with indexed tests. */
	inTests: number;
	/** One symbol per name that has some, most first, to list them with `possibleCallers`. */
	targets: { id: number; name: string; count: number }[];
}

/** Ambiguous references made by a symbol: their targets are unknown. */
export interface AmbiguousCallees {
	total: number;
	calls: number;
	names: string[];
}

export interface Lookup {
	symbol: SymbolInfo | undefined;
	alternatives: SymbolInfo[];
}

export interface StrictSymbolResolution {
	status: "exact" | "ambiguous" | "missing";
	symbol?: SymbolInfo;
	candidates: SymbolInfo[];
	reason?: string;
}

/**
 * Splits a path-qualified symbol reference (`src/core/graph.ts:Graph.callers` or
 * `src/Booking.php:App\Booking::create`) on the first single colon (ignoring PHP `::`).
 */
export function splitPathQualifiedSymbol(ref: string): { path: string; symbol: string } | undefined {
	const text = ref.trim();
	for (let i = 0; i < text.length; i++) {
		if (text[i] === ":" && text[i - 1] !== ":" && text[i + 1] !== ":") {
			return {
				path: normalizeInputPath(text.slice(0, i)),
				symbol: text.slice(i + 1).trim(),
			};
		}
	}
	return undefined;
}

export interface ImpactEntry {
	symbol: SymbolInfo;
	depth: number;
	resolution: Resolution;
}

interface TraceLink {
	from: number;
	source: number;
	line: number;
}

export interface TraceStep {
	symbol: SymbolInfo;
	/** Reference to the next symbol, or null at the destination. */
	line: number | null;
	/** Member containing the reference when expanding a class. */
	via?: SymbolInfo;
}

export interface ContextEntry {
	symbol: SymbolInfo;
	score: number;
	callers: string[];
	callees: string[];
	code?: string;
}

export interface ExploreFile {
	path: string;
	blocks: { symbol: SymbolInfo; code: string }[];
}

export interface FileInfo {
	path: string;
	lang: string;
	lines: number;
	symbols: number;
	error: string | null;
}

export interface TestCase {
	symbol: SymbolInfo;
	/** Enclosing suite names from outermost to innermost. */
	suitePath: string[];
	/** Setup/teardown hooks in the same file or any enclosing suite. */
	sharedSetup: SymbolInfo[];
}

export interface TestFallbackInfo {
	id: number;
	path: string;
	kind: TestFallbackKind;
	reason: TestFallbackReason;
	runner: string;
	suite: SymbolInfo | null;
	startLine: number;
	endLine: number;
}

export interface TestImpact {
	/** Statically named tests that directly or transitively reference the symbol. */
	tests: { test: SymbolInfo; suitePath: string[]; depth: number; resolution: Resolution }[];
	/** Shared setup hooks, suite bodies or file-level setup in test files, without asserting every candidate test ran them. */
	sharedSetup: {
		/** The hook or suite symbol, or null for bare file-level setup code in a test file. */
		hook: SymbolInfo | null;
		path: string;
		line: number;
		scope: "file" | "suite";
		suite: SymbolInfo | null;
		depth: number;
		resolution: Resolution;
		candidateTests: SymbolInfo[];
	}[];
	/** References inside dynamically named tests or unsupported runners. */
	fallbacks: {
		fallback: TestFallbackInfo;
		line: number;
		depth: number;
		resolution: Resolution;
	}[];
}

export interface AffectedDependent {
	symbol: SymbolInfo;
	depth: number;
	resolution: Resolution;
	via: SymbolInfo;
	seed: SymbolInfo;
	line: number;
}

export interface AffectedTest {
	test: SymbolInfo;
	suitePath: string[];
	depth: number;
	resolution: Resolution;
	via: SymbolInfo;
	seed: SymbolInfo;
	line: number;
}

export interface AffectedSetup {
	hook: SymbolInfo | null;
	path: string;
	line: number;
	scope: "file" | "suite";
	suite: SymbolInfo | null;
	depth: number;
	resolution: Resolution;
	via: SymbolInfo;
	seed: SymbolInfo;
	candidateTests: SymbolInfo[];
}

export interface AffectedFallback {
	fallback: TestFallbackInfo;
	line: number;
	depth: number;
	resolution: Resolution;
	via: SymbolInfo;
	seed: SymbolInfo;
}

export interface AffectedResult {
	/** Deduplicated indexed files analyzed. */
	files: string[];
	/** Input paths not found in the index (missing, deleted, or excluded). */
	missing: string[];
	/** Non-test symbols reached via exact references. */
	dependents: AffectedDependent[];
	/** Non-test symbols reached via at least one inferred edge. */
	inferredDependents: AffectedDependent[];
	/** Statically named tests reached via exact references. */
	tests: AffectedTest[];
	/** Statically named tests reached via at least one inferred edge. */
	inferredTests: AffectedTest[];
	/** Shared setup hooks, suite bodies, or bare file-level setup in test files. */
	sharedSetup: AffectedSetup[];
	/** References inside dynamically named tests or unsupported runners. */
	fallbacks: AffectedFallback[];
}

export interface Status {
	root: string;
	files: number;
	symbols: number;
	refs: number;
	languages: Record<string, number>;
	resolution: Record<string, number>;
	failed: { path: string; error: string }[];
	lastSync: string | undefined;
}

const SYMBOL_COLUMNS = `s.id, s.name, s.qualified_name AS qualifiedName, s.kind, f.path, f.lang,
	s.start_line AS startLine, s.end_line AS endLine, s.signature, s.exported, s.parent_id AS parentId`;

const KIND_WEIGHT: Record<string, number> = {
	class: 3,
	interface: 2,
	trait: 2,
	enum: 1,
	type: 1,
	function: 3,
	method: 2,
	// Fields and constants rarely answer "how does X work"; they still win on an exact name.
	property: -4,
	constant: -1,
	variable: -3,
	suite: -5,
	test: -5,
	hook: -6,
};

const STOPWORDS = new Set(
	(
		"the and for with that this from into how does what where when which who why are was were has have " +
		"not but all any can could should would will there their them then than also like just only " +
		"como que para por con los las del una uno donde cuando funciona hace este esta"
	).split(" "),
);

/** Common verbs and nouns: noise in prose, but real method names (`find`, `get`). Exact matches only. */
const WEAK_WORDS = new Set(
	(
		"use uses used using work works make makes get set add new file code function method class find show " +
		"list create update delete remove load save read write run handle check"
	).split(" "),
);

type RawSymbol = Omit<SymbolInfo, "exported"> & { exported: number };

/** Read-only queries over the index. */
export class Graph {
	constructor(
		readonly db: Database,
		readonly root: string,
	) {}

	status(): Status {
		const count = (sql: string) => (this.db.query<{ n: number }, []>(sql).get()?.n ?? 0) as number;
		const languages: Record<string, number> = {};
		for (const row of this.db
			.query<{ lang: string; n: number }, []>("SELECT lang, COUNT(*) AS n FROM files GROUP BY lang ORDER BY lang")
			.all()) {
			languages[row.lang] = row.n;
		}
		const resolution: Record<string, number> = {};
		for (const row of this.db
			.query<{ resolution: string; n: number }, []>(
				"SELECT resolution, COUNT(*) AS n FROM refs GROUP BY resolution ORDER BY n DESC",
			)
			.all()) {
			resolution[row.resolution] = row.n;
		}
		return {
			root: this.root,
			files: count("SELECT COUNT(*) AS n FROM files"),
			symbols: count("SELECT COUNT(*) AS n FROM symbols"),
			refs: count("SELECT COUNT(*) AS n FROM refs"),
			languages,
			resolution,
			failed: this.db
				.query<{ path: string; error: string }, []>(
					"SELECT path, error FROM files WHERE error IS NOT NULL ORDER BY path LIMIT 50",
				)
				.all(),
			lastSync: getMeta(this.db, "last_sync"),
		};
	}

	search(input: { query: string; kind?: string; lang?: string; limit?: number }): SymbolInfo[] {
		const query = input.query.trim();
		if (!query) return [];
		const filters: string[] = ["(s.name LIKE ?1 ESCAPE '\\' OR s.qualified_name LIKE ?1 ESCAPE '\\')"];
		const params: string[] = [`%${escapeLike(query)}%`];
		if (input.kind) {
			filters.push(`s.kind = ?${params.length + 1}`);
			params.push(input.kind);
		}
		if (input.lang) {
			filters.push(`f.lang = ?${params.length + 1}`);
			params.push(input.lang === "jsx" ? "javascript" : input.lang);
		}
		const rows = this.symbolsWhere(filters.join(" AND "), params, 1000);
		const lower = query.toLowerCase();
		const rank = (s: SymbolInfo) => {
			const name = s.name.toLowerCase();
			let score = 0;
			if (s.name === query || s.qualifiedName === query) score += 100;
			else if (name === lower) score += 80;
			else if (name.startsWith(lower)) score += 50;
			else if (name.includes(lower)) score += 30;
			else score += 10; // matched through the qualified name
			return score + (KIND_WEIGHT[s.kind] ?? 0) + (s.exported ? 1 : 0) - s.path.length / 1000;
		};
		return rows
			.map((s) => [s, rank(s)] as const)
			.sort((a, b) => b[1] - a[1])
			.slice(0, input.limit ?? 20)
			.map(([s]) => s);
	}

	/**
	 * Resolves a user-supplied symbol reference. Accepts an id (`#12`), a
	 * qualified name (`Class.method`, `App\Foo::bar`), `path:name`, or a bare name.
	 */
	lookup(ref: string): Lookup {
		const text = ref.trim();
		const idMatch = /^#?(\d+)$/.exec(text);
		if (idMatch) {
			const hit = this.symbolsWhere("s.id = ?1", [idMatch[1] as string], 1);
			return { symbol: hit[0], alternatives: [] };
		}

		const colon = text.lastIndexOf(":");
		if (colon > 0 && text[colon - 1] !== ":" && text[colon + 1] !== ":") {
			const path = text.slice(0, colon);
			const name = text.slice(colon + 1);
			const hits = this.symbolsWhere(
				"(f.path = ?1 OR f.path LIKE ?2 ESCAPE '\\') AND (s.name = ?3 OR s.qualified_name = ?3)",
				[path, `%${escapeLike(path)}`, name],
				20,
			);
			if (hits.length > 0) return this.best(hits);
		}

		for (const where of [
			"s.qualified_name = ?1",
			"s.name = ?1",
			"s.qualified_name = ?1 COLLATE NOCASE",
			"s.name = ?1 COLLATE NOCASE",
		]) {
			const hits = this.symbolsWhere(where, [text], 50);
			if (hits.length > 0) return this.best(hits);
		}
		// `Class.method` written against a PHP `Class::method` symbol, or vice versa.
		// A qualified suffix also matches (`Signup::register` → `App\Services\Signup::register`),
		// as does `Class.method` written against a PHP `Class::method`, and vice versa.
		const alt = text.includes("::") ? text.replace("::", ".") : text.replace(".", "::");
		for (const form of new Set([text, alt])) {
			const hits = this.symbolsWhere("s.qualified_name LIKE ?1 ESCAPE '\\'", [`%${escapeLike(form)}`], 20);
			if (hits.length > 0) return this.best(hits);
		}
		return { symbol: undefined, alternatives: this.search({ query: text, limit: 5 }) };
	}

	/**
	 * Strict, non-guessing symbol resolution for operation bindings and reverse lookup.
	 * Never silently picks among multiple matches and never accepts SQLite symbol IDs.
	 */
	resolveStrict(ref: string, opts: { requirePath?: boolean } = {}): StrictSymbolResolution {
		const text = ref.trim();
		if (!text) return { status: "missing", candidates: [], reason: "empty symbol reference" };
		if (/^#?\d+$/.test(text)) {
			return {
				status: "missing",
				candidates: [],
				reason: 'SQLite symbol IDs are not stable references; use "path:qualifiedName"',
			};
		}

		const split = splitPathQualifiedSymbol(text);
		if (split) {
			const { path, symbol } = split;
			if (!path || !symbol) {
				return { status: "missing", candidates: [], reason: `invalid path-qualified symbol "${text}"` };
			}
			const exact = this.symbolsWhere(
				"f.path = ?1 AND s.qualified_name = ?2 ORDER BY f.path, s.start_line, s.id",
				[path, symbol],
				20,
			);
			if (exact.length === 1) {
				return { status: "exact", symbol: exact[0], candidates: [] };
			}
			if (exact.length > 1) {
				return {
					status: "ambiguous",
					candidates: exact,
					reason: `multiple symbols match "${path}:${symbol}" in ${path}`,
				};
			}

			// Check suffix path matches without silently binding a non-exact path.
			const suffixHits = this.symbolsWhere(
				"f.path LIKE ?1 ESCAPE '\\' AND s.qualified_name = ?2 ORDER BY f.path, s.start_line, s.id",
				[`%/${escapeLike(path)}`, symbol],
				20,
			);
			if (suffixHits.length > 1) {
				return {
					status: "ambiguous",
					candidates: suffixHits,
					reason: `path "${path}" is not an exact project-relative path and matches ${suffixHits.length} files`,
				};
			}

			const candidates: SymbolInfo[] = [];
			const seenIds = new Set<number>();
			const pushCandidates = (list: SymbolInfo[]) => {
				for (const item of list) {
					if (seenIds.has(item.id)) continue;
					seenIds.add(item.id);
					candidates.push(item);
					if (candidates.length >= 8) break;
				}
			};
			pushCandidates(suffixHits);
			if (candidates.length < 8) {
				pushCandidates(
					this.symbolsWhere("(s.qualified_name = ?1 OR s.name = ?1) ORDER BY f.path, s.start_line, s.id", [symbol], 8),
				);
			}
			if (candidates.length < 8) {
				const bareName = symbol.includes("::")
					? (symbol.split("::").pop() ?? symbol)
					: symbol.includes(".")
						? (symbol.split(".").pop() ?? symbol)
						: symbol;
				if (bareName && bareName !== symbol) {
					pushCandidates(this.symbolsWhere("s.name = ?1 ORDER BY f.path, s.start_line, s.id", [bareName], 8));
				}
			}
			if (candidates.length < 8) {
				const inFile = this.fileSymbols(path).filter(
					(s) => s.kind !== "test" && s.kind !== "suite" && s.kind !== "hook",
				);
				pushCandidates(inFile.slice(0, 8));
			}

			const fileExists =
				this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM files WHERE path = ?1").get(path)?.n ?? 0;
			const reason =
				suffixHits.length === 1
					? `path "${path}" not found at project root; candidate at "${suffixHits[0]?.path}:${suffixHits[0]?.qualifiedName}"`
					: fileExists > 0
						? `symbol "${symbol}" not found in ${path}`
						: `file "${path}" is not in the index`;
			return { status: "missing", candidates, reason };
		}

		// Unqualified reference (no single `:` path separator).
		const matches = this.symbolsWhere(
			"(s.qualified_name = ?1 OR s.name = ?1) ORDER BY f.path, s.start_line, s.id",
			[text],
			20,
		);
		if (matches.length > 1) {
			return {
				status: "ambiguous",
				candidates: matches,
				reason: `"${text}" matches ${matches.length} symbols; qualify with "path:qualifiedName"`,
			};
		}
		if (matches.length === 1) {
			const only = matches[0] as SymbolInfo;
			if (opts.requirePath) {
				return {
					status: "missing",
					candidates: matches,
					reason: `binding "${text}" must be path-qualified (use "${only.path}:${only.qualifiedName}")`,
				};
			}
			return { status: "exact", symbol: only, candidates: [] };
		}
		return {
			status: "missing",
			candidates: this.search({ query: text, limit: 5 }),
			reason: `no symbol matches "${text}"`,
		};
	}

	callers(symbol: SymbolInfo, limit = 50): Edge[] {
		const rows = this.db
			.query<EdgeRow, [number, number]>(
				`SELECT r.kind AS edgeKind, r.line, r.name AS refName, r.resolution, rf.path AS refPath, ${SYMBOL_COLUMNS}
				 FROM refs r
				 JOIN files rf ON rf.id = r.file_id
				 LEFT JOIN symbols s ON s.id = r.from_id
				 LEFT JOIN files f ON f.id = s.file_id
				 WHERE r.target_id = ?1
				 ORDER BY r.resolution = 'exact' DESC, rf.path, r.line
				 LIMIT ?2`,
			)
			.all(symbol.id, limit);
		return rows.map(toEdge);
	}

	/**
	 * References stored without a target because several symbols share the name, this one among
	 * them. Never mixed into `callers` or `impact`: any of them may belong to another symbol.
	 */
	possibleCallers(symbol: SymbolInfo, offset = 0, limit = 0): PossibleCallers {
		const isMember = symbol.parentId !== null;
		// The linker matches names across languages, but PHP and JS cannot call each other.
		const where = `r.resolution = 'ambiguous' AND r.name = ?1 AND (rf.lang = 'php') = ?2
			AND r.receiver IS ${isMember ? "NOT NULL" : "NULL"}`;
		const params = [symbol.name, symbol.lang === "php" ? 1 : 0];
		const groups = this.db
			.query<{ kind: string; n: number }, (string | number)[]>(
				`SELECT r.kind, COUNT(*) AS n FROM refs r JOIN files rf ON rf.id = r.file_id WHERE ${where} GROUP BY r.kind`,
			)
			.all(...params)
			.filter((g) => isNameCandidate(symbol.kind, isMember, isMember ? null : g.kind));
		const total = groups.reduce((sum, g) => sum + g.n, 0);
		const calls = groups.find((g) => g.kind === "call")?.n ?? 0;
		if (limit === 0 || offset >= total) return { total, calls, edges: [] };
		const rows = this.db
			.query<EdgeRow, (string | number)[]>(
				`SELECT r.kind AS edgeKind, r.line, r.name AS refName, r.resolution, rf.path AS refPath, ${SYMBOL_COLUMNS}
				 FROM refs r
				 JOIN files rf ON rf.id = r.file_id
				 LEFT JOIN symbols s ON s.id = r.from_id
				 LEFT JOIN files f ON f.id = s.file_id
				 WHERE ${where} AND r.kind IN (${groups.map(() => "?").join(",")})
				 ORDER BY rf.path, r.line, r.id
				 LIMIT ? OFFSET ?`,
			)
			.all(...params, ...groups.map((g) => g.kind), limit, offset);
		return { total, calls, edges: rows.map(toEdge) };
	}

	/**
	 * Possible callers of what `affected` starts from, the changed files' symbols with tests aside.
	 * Calls made by those symbols or at the top level of those files are left out.
	 */
	possibleCallersOfFiles(paths: string[]): PossibleCallerSummary {
		const seeds: SeedRow[] = [];
		for (const chunk of chunks(paths, 500)) {
			const rows = this.db
				.query<SeedRow, string[]>(
					`SELECT ${SEED_COLUMNS} FROM symbols s JOIN files f ON f.id = s.file_id
					 WHERE f.path IN (${chunk.map(() => "?").join(",")}) AND s.kind NOT IN ('suite', 'test', 'hook')`,
				)
				.all(...chunk);
			for (const row of rows) seeds.push(row);
		}
		const own = new Set(seeds.map((s) => s.id));
		const { summary, fileIds } = this.countPossible(seeds, own, new Set(paths));
		const testFiles = this.filesWithTests([...new Set(fileIds)]);
		return { ...summary, inTests: fileIds.filter((id) => testFiles.has(id)).length };
	}

	/**
	 * `possibleCallers` of a class's members, which `impact` starts from too, leaving out calls
	 * the class makes itself. `impact` does not say which are in tests, so `inTests` stays 0.
	 */
	possibleMemberCallers(symbol: SymbolInfo): PossibleCallerSummary {
		const members = this.db
			.query<SeedRow, [number]>(
				`SELECT ${SEED_COLUMNS} FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.parent_id = ?`,
			)
			.all(symbol.id);
		return this.countPossible(members, new Set([symbol.id, ...members.map((m) => m.id)])).summary;
	}

	/**
	 * `possibleCallers` of many symbols together, each reference counted once. Symbols are reduced
	 * to their distinct names first, so a name that many of them share is read once. Every
	 * reference is counted under a target whose `callers` answer lists it.
	 */
	private countPossible(
		seeds: SeedRow[],
		own: Set<number>,
		ownFiles?: Set<string>,
	): { summary: PossibleCallerSummary; fileIds: number[] } {
		// Name, side of the receiver rule and language family → the lowest id of each symbol kind.
		const wanted = new Map<string, Map<string, number>>();
		const names = new Set<string>();
		for (const seed of seeds) {
			const key = `${seed.member} ${seed.php} ${seed.name}`;
			const kinds = wanted.get(key) ?? new Map<string, number>();
			kinds.set(seed.kind, Math.min(seed.id, kinds.get(seed.kind) ?? seed.id));
			wanted.set(key, kinds);
			names.add(seed.name);
		}

		// Per key, how many references of each reference kind were found.
		const found = new Map<string, { name: string; member: boolean; refKinds: Map<string, number> }>();
		const fileIds: number[] = [];
		let calls = 0;
		for (const chunk of chunks([...names], 500)) {
			const rows = this.db
				.query<PossibleRow, string[]>(
					`SELECT r.name, r.kind, r.from_id AS fromId, r.file_id AS fileId, f.path,
					        r.receiver IS NOT NULL AS member, f.lang = 'php' AS php
					 FROM refs r JOIN files f ON f.id = r.file_id
					 WHERE r.resolution = 'ambiguous' AND r.name IN (${chunk.map(() => "?").join(",")})`,
				)
				.all(...chunk);
			for (const row of rows) {
				if (row.fromId === null ? ownFiles?.has(row.path) : own.has(row.fromId)) continue;
				const key = `${row.member} ${row.php} ${row.name}`;
				const member = row.member === 1;
				const kinds = wanted.get(key);
				if (!kinds || ![...kinds.keys()].some((k) => isNameCandidate(k, member, member ? null : row.kind))) continue;
				const entry = found.get(key) ?? { name: row.name, member, refKinds: new Map<string, number>() };
				entry.refKinds.set(row.kind, (entry.refKinds.get(row.kind) ?? 0) + 1);
				found.set(key, entry);
				fileIds.push(row.fileId);
				if (row.kind === "call") calls++;
			}
		}

		const targets: PossibleCallerSummary["targets"] = [];
		for (const [key, { name, member, refKinds }] of found) {
			// `callers` of a class lists more reference kinds than that of a function: take the symbol
			// that lists the most of what is left, until every reference is under one.
			while (refKinds.size > 0) {
				let best = { id: 0, count: 0, listed: [] as string[] };
				for (const [kind, id] of wanted.get(key) ?? []) {
					const listed = [...refKinds.keys()].filter((r) => isNameCandidate(kind, member, member ? null : r));
					const count = listed.reduce((sum, r) => sum + (refKinds.get(r) ?? 0), 0);
					if (count > best.count || (count === best.count && count > 0 && id < best.id)) {
						best = { id, count, listed };
					}
				}
				targets.push({ id: best.id, name, count: best.count });
				for (const r of best.listed) refKinds.delete(r);
			}
		}
		targets.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name) || a.id - b.id);
		return { summary: { total: fileIds.length, calls, inTests: 0, targets }, fileIds };
	}

	/** Ambiguous references made by the symbol or its members, leaving types out as `callees` does. */
	ambiguousCallees(symbol: SymbolInfo): AmbiguousCallees {
		const ids = [symbol.id, ...this.memberIds(symbol.id)];
		const rows = this.db
			.query<{ name: string; kind: string; n: number }, number[]>(
				`SELECT name, kind, COUNT(*) AS n FROM refs
				 WHERE from_id IN (${ids.map(() => "?").join(",")}) AND resolution = 'ambiguous' AND kind != 'type'
				 GROUP BY name, kind ORDER BY MIN(line), name`,
			)
			.all(...ids);
		return {
			total: rows.reduce((sum, r) => sum + r.n, 0),
			calls: rows.reduce((sum, r) => sum + (r.kind === "call" ? r.n : 0), 0),
			names: [...new Set(rows.map((r) => r.name))],
		};
	}

	callees(symbol: SymbolInfo, opts: { limit?: number; includeExternal?: boolean } = {}): Edge[] {
		const ids = [symbol.id, ...this.memberIds(symbol.id)];
		// Types a symbol mentions are not things it calls; `callers` and `impact` still count them.
		const resolvedOnly = opts.includeExternal
			? "AND r.kind != 'type'"
			: "AND r.target_id IS NOT NULL AND r.kind != 'type'";
		const rows = this.db
			.query<EdgeRow, number[]>(
				`SELECT r.kind AS edgeKind, r.line, r.name AS refName, r.resolution, rf.path AS refPath, ${SYMBOL_COLUMNS}
				 FROM refs r
				 JOIN files rf ON rf.id = r.file_id
				 LEFT JOIN symbols s ON s.id = r.target_id
				 LEFT JOIN files f ON f.id = s.file_id
				 WHERE r.from_id IN (${ids.map(() => "?").join(",")}) ${resolvedOnly}
				 ORDER BY r.line`,
			)
			.all(...ids);
		// One entry per distinct target; the first call site wins.
		const seen = new Set<string>();
		const edges: Edge[] = [];
		for (const edge of rows.map(toEdge)) {
			const key = edge.symbol ? `#${edge.symbol.id}` : `${edge.resolution}:${edge.name}`;
			if (seen.has(key)) continue;
			seen.add(key);
			edges.push(edge);
		}
		return edges.slice(0, opts.limit ?? 50);
	}

	/** Everything that (transitively) references the symbol or one of its members. */
	impact(symbol: SymbolInfo, depth = 2): ImpactEntry[] {
		const seeds = [symbol.id, ...this.memberIds(symbol.id)];
		const depthById = new Map<number, number>();
		const resolutionById = new Map<number, Resolution>();
		for (const id of seeds) {
			depthById.set(id, 0);
			resolutionById.set(id, "exact");
		}
		const orderedIds: number[] = [];
		let frontier = new Map<number, Resolution>(seeds.map((id) => [id, "exact"]));

		for (let level = 1; level <= depth && frontier.size > 0; level++) {
			const next = new Map<number, Resolution>();
			const frontierIds = [...frontier.keys()];
			for (const chunk of chunks(frontierIds, 500)) {
				const rows = this.db
					.query<{ fromId: number; targetId: number; resolution: Resolution }, number[]>(
						`SELECT DISTINCT from_id AS fromId, target_id AS targetId, resolution FROM refs
						 WHERE target_id IN (${chunk.map(() => "?").join(",")}) AND from_id IS NOT NULL`,
					)
					.all(...chunk);
				for (const { fromId, targetId, resolution } of rows) {
					const targetRes = frontier.get(targetId);
					if (!targetRes) continue;
					const res = combineResolution(targetRes, resolution);
					const best = resolutionById.get(fromId);
					if (best === undefined) {
						depthById.set(fromId, level);
						resolutionById.set(fromId, res);
						orderedIds.push(fromId);
						next.set(fromId, res);
					} else if (best !== "exact" && res === "exact") {
						resolutionById.set(fromId, "exact");
						next.set(fromId, "exact");
					}
				}
			}
			frontier = next;
		}

		return this.byIds(orderedIds).map((s) => ({
			symbol: s,
			depth: depthById.get(s.id) as number,
			resolution: resolutionById.get(s.id) as Resolution,
		}));
	}

	/** Shortest reference path from one symbol to another (breadth-first). */
	trace(from: SymbolInfo, to: SymbolInfo, maxDepth = 6): TraceStep[] | undefined {
		const prev = new Map<number, TraceLink | null>([[from.id, null]]);
		let frontier = [from.id];
		const edges = this.db.prepare<{ target: number; line: number }, [number]>(
			"SELECT target_id AS target, line FROM refs WHERE from_id = ? AND target_id IS NOT NULL AND kind != 'type'",
		);
		for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
			const next: number[] = [];
			for (const id of frontier) {
				// A class reaches whatever its members reach.
				for (const source of [id, ...this.memberIds(id)]) {
					for (const edge of edges.all(source)) {
						if (prev.has(edge.target)) continue;
						prev.set(edge.target, { from: id, source, line: edge.line });
						if (edge.target === to.id) return this.buildPath(prev, to);
						next.push(edge.target);
					}
				}
			}
			frontier = next;
		}
		return undefined;
	}

	members(symbol: SymbolInfo): SymbolInfo[] {
		return this.symbolsWhere("s.parent_id = ?1", [String(symbol.id)], 500).sort((a, b) => a.startLine - b.startLine);
	}

	parent(symbol: SymbolInfo): SymbolInfo | undefined {
		const row = this.db
			.query<{ parent_id: number | null }, [number]>("SELECT parent_id FROM symbols WHERE id = ?")
			.get(symbol.id);
		return row?.parent_id ? this.byIds([row.parent_id])[0] : undefined;
	}

	/**
	 * Source of a symbol, read from disk at call time. The caller fits it to a
	 * token budget; `maxLines` only guards against pathological symbols.
	 */
	code(symbol: SymbolInfo, maxLines = 2000): string | undefined {
		let text: string;
		try {
			text = readFileSync(join(this.root, symbol.path), "utf8");
		} catch {
			return undefined;
		}
		return text
			.split("\n")
			.slice(symbol.startLine - 1, Math.min(symbol.endLine, symbol.startLine - 1 + maxLines))
			.join("\n");
	}

	/** Ranked symbols for a natural-language task, with neighbours and (optionally) source. */
	context(input: { task: string; maxSymbols?: number; includeCode?: boolean }): ContextEntry[] {
		const ranked = this.rankByTerms(input.task).slice(0, input.maxSymbols ?? 8);
		return ranked.map(({ symbol, score }) => ({
			symbol,
			score,
			callers: [...new Set(this.callers(symbol, 20).map(edgeLabel))].slice(0, 5),
			callees: [...new Set(this.callees(symbol, { limit: 20 }).map(edgeLabel))].slice(0, 5),
			code: input.includeCode === false ? undefined : this.code(symbol),
		}));
	}

	/** Every symbol of a file, in source order (members follow their class). */
	fileSymbols(path: string): SymbolInfo[] {
		return this.symbolsWhere("f.path = ?1", [path], 5000).sort((a, b) => a.startLine - b.startLine || a.id - b.id);
	}

	/** Statically named test cases (all or in one file) with their suite path and enclosing shared setup hooks. */
	testCases(path?: string): TestCase[] {
		const tests = path
			? this.symbolsWhere("s.kind = 'test' AND f.path = ?1", [path], 5000)
			: this.symbolsWhere("s.kind = 'test'", [], 5000);
		tests.sort((a, b) => a.path.localeCompare(b.path) || a.startLine - b.startLine || a.id - b.id);
		const byFile = new Map<string, SymbolInfo[]>();
		const fileSyms = (filePath: string) => {
			let list = byFile.get(filePath);
			if (!list) {
				list = this.fileSymbols(filePath);
				byFile.set(filePath, list);
			}
			return list;
		};
		return tests.map((symbol) => {
			const syms = fileSyms(symbol.path);
			const byId = new Map(syms.map((s) => [s.id, s]));
			const ancestors = ancestorSuites(symbol, byId);
			const ancestorIds = new Set(ancestors.map((s) => s.id));
			const sharedSetup = syms.filter((s) => s.kind === "hook" && (s.parentId === null || ancestorIds.has(s.parentId)));
			return {
				symbol,
				suitePath: ancestors.map((s) => s.name),
				sharedSetup,
			};
		});
	}

	/** Recorded dynamic-name and unsupported-runner fallbacks (all or in one file). */
	testFallbacks(path?: string): TestFallbackInfo[] {
		const rows = path
			? this.db
					.query<FallbackRow, [string]>(
						`SELECT tf.id, f.path, tf.suite_id AS suiteId, tf.kind, tf.reason, tf.runner,
						        tf.start_line AS startLine, tf.end_line AS endLine
						 FROM test_fallbacks tf
						 JOIN files f ON f.id = tf.file_id
						 WHERE f.path = ?1
						 ORDER BY tf.start_line, tf.end_line, tf.id`,
					)
					.all(path)
			: this.db
					.query<FallbackRow, []>(
						`SELECT tf.id, f.path, tf.suite_id AS suiteId, tf.kind, tf.reason, tf.runner,
						        tf.start_line AS startLine, tf.end_line AS endLine
						 FROM test_fallbacks tf
						 JOIN files f ON f.id = tf.file_id
						 ORDER BY f.path, tf.start_line, tf.end_line, tf.id`,
					)
					.all();
		const suiteIds = [...new Set(rows.map((r) => r.suiteId).filter((id): id is number => id !== null))];
		const suites = new Map(this.byIds(suiteIds).map((s) => [s.id, s]));
		return rows.map((r) => ({
			id: r.id,
			path: r.path,
			kind: r.kind,
			reason: r.reason,
			runner: r.runner,
			suite: r.suiteId !== null ? (suites.get(r.suiteId) ?? null) : null,
			startLine: r.startLine,
			endLine: r.endLine,
		}));
	}

	/**
	 * Reverse-walks references from `symbol` (and its members) to separate:
	 * - statically named test cases (direct or via helpers),
	 * - shared setup hooks / suite bodies (with scoped candidate tests, without asserting execution),
	 * - explicit fallbacks for dynamically named tests and unsupported runners.
	 */
	testImpact(symbol: SymbolInfo, depth = 3): TestImpact {
		const seed = [symbol.id, ...this.memberIds(symbol.id)];
		const seen = new Set<number>(seed);
		let frontier = new Map<number, Resolution>(seed.map((id) => [id, "exact"]));

		const testsMap = new Map<number, TestImpact["tests"][number]>();
		const setupMap = new Map<string, TestImpact["sharedSetup"][number]>();
		const fallbackMap = new Map<number, TestImpact["fallbacks"][number]>();

		const fileSymCache = new Map<string, { list: SymbolInfo[]; byId: Map<number, SymbolInfo> }>();
		const fileFbCache = new Map<string, TestFallbackInfo[]>();
		const getFileSyms = (filePath: string) => {
			let entry = fileSymCache.get(filePath);
			if (!entry) {
				const list = this.fileSymbols(filePath);
				entry = { list, byId: new Map(list.map((s) => [s.id, s])) };
				fileSymCache.set(filePath, entry);
			}
			return entry;
		};
		const getFileFallbacks = (filePath: string) => {
			let list = fileFbCache.get(filePath);
			if (!list) {
				list = this.testFallbacks(filePath);
				fileFbCache.set(filePath, list);
			}
			return list;
		};

		for (let level = 1; level <= depth && frontier.size > 0; level++) {
			const frontierIds = [...frontier.keys()];
			const rows: { refPath: string; fromId: number | null; targetId: number; line: number; resolution: Resolution }[] =
				[];
			for (const chunk of chunks(frontierIds, 500)) {
				rows.push(
					...this.db
						.query<
							{ refPath: string; fromId: number | null; targetId: number; line: number; resolution: Resolution },
							number[]
						>(
							`SELECT f.path AS refPath, r.from_id AS fromId, r.target_id AS targetId, r.line, r.resolution
							 FROM refs r
							 JOIN files f ON f.id = r.file_id
							 WHERE r.target_id IN (${chunk.map(() => "?").join(",")})`,
						)
						.all(...chunk),
				);
			}

			const fromIds = [...new Set(rows.map((r) => r.fromId).filter((id): id is number => id !== null))];
			const fromSyms = new Map(this.byIds(fromIds).map((s) => [s.id, s]));
			const next = new Map<number, Resolution>();

			for (const row of rows) {
				const prevRes = frontier.get(row.targetId) ?? "exact";
				const res = combineResolution(prevRes, row.resolution);
				const fromSym = row.fromId !== null ? fromSyms.get(row.fromId) : undefined;

				if (!fromSym || fromSym.kind === "suite") {
					const fb = innermostFallback(getFileFallbacks(row.refPath), row.line);
					if (fb) {
						const prev = fallbackMap.get(fb.id);
						if (!prev || (prev.depth === level && prev.resolution !== "exact" && res === "exact")) {
							fallbackMap.set(fb.id, { fallback: fb, line: row.line, depth: level, resolution: res });
						}
						continue;
					}
					if (!fromSym) {
						// Bare file-level setup in a test file (e.g. top-level `await seed()`) runs before its tests.
						const { list } = getFileSyms(row.refPath);
						const candidateTests = list.filter((s) => s.kind === "test");
						if (candidateTests.length > 0) {
							const key = `file:${row.refPath}:${row.line}`;
							const prev = setupMap.get(key);
							if (!prev || (prev.depth === level && prev.resolution !== "exact" && res === "exact")) {
								setupMap.set(key, {
									hook: null,
									path: row.refPath,
									line: row.line,
									scope: "file",
									suite: null,
									depth: level,
									resolution: res,
									candidateTests,
								});
							}
						}
						continue;
					}
				}

				if (fromSym.kind === "test") {
					const prev = testsMap.get(fromSym.id);
					if (!prev || (prev.depth === level && prev.resolution !== "exact" && res === "exact")) {
						const { byId } = getFileSyms(fromSym.path);
						testsMap.set(fromSym.id, {
							test: fromSym,
							suitePath: ancestorSuites(fromSym, byId).map((s) => s.name),
							depth: level,
							resolution: res,
						});
					}
					continue;
				}

				if (fromSym.kind === "hook" || fromSym.kind === "suite") {
					const key = `sym:${fromSym.id}`;
					const prev = setupMap.get(key);
					if (!prev || (prev.depth === level && prev.resolution !== "exact" && res === "exact")) {
						const { list, byId } = getFileSyms(fromSym.path);
						const suite =
							fromSym.kind === "suite"
								? fromSym
								: fromSym.parentId !== null
									? (byId.get(fromSym.parentId) ?? null)
									: null;
						const scope = suite ? "suite" : "file";
						const candidateTests = list.filter(
							(s) => s.kind === "test" && (suite === null || ancestorSuites(s, byId).some((a) => a.id === suite.id)),
						);
						setupMap.set(key, {
							hook: fromSym,
							path: fromSym.path,
							line: fromSym.startLine,
							scope,
							suite,
							depth: level,
							resolution: res,
							candidateTests,
						});
					}
					continue;
				}

				if (!seen.has(fromSym.id)) {
					seen.add(fromSym.id);
					next.set(fromSym.id, res);
				} else if (next.has(fromSym.id) && next.get(fromSym.id) !== "exact" && res === "exact") {
					next.set(fromSym.id, "exact");
				}
			}

			frontier = next;
		}

		const byLocation = (
			a: { depth: number; path: string; line: number },
			b: { depth: number; path: string; line: number },
		) => a.depth - b.depth || a.path.localeCompare(b.path) || a.line - b.line;

		return {
			tests: [...testsMap.values()].sort((a, b) =>
				byLocation(
					{ depth: a.depth, path: a.test.path, line: a.test.startLine },
					{ depth: b.depth, path: b.test.path, line: b.test.startLine },
				),
			),
			sharedSetup: [...setupMap.values()].sort((a, b) =>
				byLocation({ depth: a.depth, path: a.path, line: a.line }, { depth: b.depth, path: b.path, line: b.line }),
			),
			fallbacks: [...fallbackMap.values()].sort((a, b) =>
				byLocation(
					{ depth: a.depth, path: a.fallback.path, line: a.fallback.startLine },
					{ depth: b.depth, path: b.fallback.path, line: b.fallback.startLine },
				),
			),
		};
	}

	/**
	 * File-based reverse impact across one or more changed files.
	 * Deduplicates inputs and results, separates exact references, inferred paths,
	 * shared setup and unsupported/dynamic fallbacks, and reports missing paths explicitly.
	 */
	affected(inputFiles: string[], opts: { depth?: number } = {}): AffectedResult {
		const depth = Math.max(1, opts.depth ?? 3);
		const resolvedFiles: string[] = [];
		const resolvedSet = new Set<string>();
		const missing: string[] = [];
		const seenInputs = new Set<string>();

		for (const raw of inputFiles) {
			const norm = normalizeInputPath(raw);
			if (!norm || seenInputs.has(norm)) continue;
			seenInputs.add(norm);
			const matched = this.matchFiles(norm);
			if (matched.length === 0) {
				missing.push(norm);
				continue;
			}
			for (const f of matched) {
				if (resolvedSet.has(f.path)) continue;
				resolvedSet.add(f.path);
				resolvedFiles.push(f.path);
			}
		}

		const empty: AffectedResult = {
			files: resolvedFiles,
			missing,
			dependents: [],
			inferredDependents: [],
			tests: [],
			inferredTests: [],
			sharedSetup: [],
			fallbacks: [],
		};
		if (resolvedFiles.length === 0) return empty;

		const TEST_KINDS = new Set(["suite", "test", "hook"]);
		const fileSymCache = new Map<string, { list: SymbolInfo[]; byId: Map<number, SymbolInfo> }>();
		const fileFbCache = new Map<string, TestFallbackInfo[]>();
		const getFileSyms = (filePath: string) => {
			let entry = fileSymCache.get(filePath);
			if (!entry) {
				const list = this.fileSymbols(filePath);
				entry = { list, byId: new Map(list.map((s) => [s.id, s])) };
				fileSymCache.set(filePath, entry);
			}
			return entry;
		};
		const getFileFallbacks = (filePath: string) => {
			let list = fileFbCache.get(filePath);
			if (!list) {
				list = this.testFallbacks(filePath);
				fileFbCache.set(filePath, list);
			}
			return list;
		};

		interface FrontierInfo {
			symbol: SymbolInfo;
			seed: SymbolInfo;
			resolution: Resolution;
		}
		const seen = new Set<number>();
		let frontier = new Map<number, FrontierInfo>();
		for (const filePath of resolvedFiles) {
			for (const sym of getFileSyms(filePath).list) {
				if (TEST_KINDS.has(sym.kind)) continue;
				seen.add(sym.id);
				frontier.set(sym.id, { symbol: sym, seed: sym, resolution: "exact" });
			}
		}

		const depsMap = new Map<number, AffectedDependent>();
		const testsMap = new Map<number, AffectedTest>();
		const setupMap = new Map<string, AffectedSetup>();
		const fallbackMap = new Map<number, AffectedFallback>();

		const shouldReplace = (
			prev: { depth: number; resolution: Resolution } | undefined,
			level: number,
			res: Resolution,
		) => !prev || (prev.depth === level && prev.resolution !== "exact" && res === "exact");

		for (let level = 1; level <= depth && frontier.size > 0; level++) {
			const frontierIds = [...frontier.keys()];
			const rows: { refPath: string; fromId: number | null; targetId: number; line: number; resolution: Resolution }[] =
				[];
			for (const chunk of chunks(frontierIds, 500)) {
				rows.push(
					...this.db
						.query<
							{ refPath: string; fromId: number | null; targetId: number; line: number; resolution: Resolution },
							number[]
						>(
							`SELECT f.path AS refPath, r.from_id AS fromId, r.target_id AS targetId, r.line, r.resolution
							 FROM refs r
							 JOIN files f ON f.id = r.file_id
							 WHERE r.target_id IN (${chunk.map(() => "?").join(",")})`,
						)
						.all(...chunk),
				);
			}

			const fromIds = [...new Set(rows.map((r) => r.fromId).filter((id): id is number => id !== null))];
			const fromSyms = new Map(this.byIds(fromIds).map((s) => [s.id, s]));
			const next = new Map<number, FrontierInfo>();

			for (const row of rows) {
				const targetInfo = frontier.get(row.targetId);
				if (!targetInfo) continue;
				const res = combineResolution(targetInfo.resolution, row.resolution);
				const fromSym = row.fromId !== null ? fromSyms.get(row.fromId) : undefined;

				if (!fromSym || fromSym.kind === "suite") {
					const fb = innermostFallback(getFileFallbacks(row.refPath), row.line);
					if (fb) {
						if (shouldReplace(fallbackMap.get(fb.id), level, res)) {
							fallbackMap.set(fb.id, {
								fallback: fb,
								line: row.line,
								depth: level,
								resolution: res,
								via: targetInfo.symbol,
								seed: targetInfo.seed,
							});
						}
						continue;
					}
					if (!fromSym) {
						const { list } = getFileSyms(row.refPath);
						const candidateTests = list.filter((s) => s.kind === "test");
						if (candidateTests.length > 0) {
							const key = `file:${row.refPath}:${row.line}`;
							if (shouldReplace(setupMap.get(key), level, res)) {
								setupMap.set(key, {
									hook: null,
									path: row.refPath,
									line: row.line,
									scope: "file",
									suite: null,
									depth: level,
									resolution: res,
									via: targetInfo.symbol,
									seed: targetInfo.seed,
									candidateTests,
								});
							}
						}
						continue;
					}
				}

				if (fromSym.kind === "test") {
					if (shouldReplace(testsMap.get(fromSym.id), level, res)) {
						const { byId } = getFileSyms(fromSym.path);
						testsMap.set(fromSym.id, {
							test: fromSym,
							suitePath: ancestorSuites(fromSym, byId).map((s) => s.name),
							depth: level,
							resolution: res,
							via: targetInfo.symbol,
							seed: targetInfo.seed,
							line: row.line,
						});
					}
					continue;
				}

				if (fromSym.kind === "hook" || fromSym.kind === "suite") {
					const key = `sym:${fromSym.id}`;
					if (shouldReplace(setupMap.get(key), level, res)) {
						const { list, byId } = getFileSyms(fromSym.path);
						const suite =
							fromSym.kind === "suite"
								? fromSym
								: fromSym.parentId !== null
									? (byId.get(fromSym.parentId) ?? null)
									: null;
						const scope = suite ? "suite" : "file";
						const candidateTests = list.filter(
							(s) => s.kind === "test" && (suite === null || ancestorSuites(s, byId).some((a) => a.id === suite.id)),
						);
						setupMap.set(key, {
							hook: fromSym,
							path: fromSym.path,
							line: fromSym.startLine,
							scope,
							suite,
							depth: level,
							resolution: res,
							via: targetInfo.symbol,
							seed: targetInfo.seed,
							candidateTests,
						});
					}
					continue;
				}

				if (!seen.has(fromSym.id)) {
					seen.add(fromSym.id);
					depsMap.set(fromSym.id, {
						symbol: fromSym,
						depth: level,
						resolution: res,
						via: targetInfo.symbol,
						seed: targetInfo.seed,
						line: row.line,
					});
					next.set(fromSym.id, { symbol: fromSym, seed: targetInfo.seed, resolution: res });
				} else if (next.has(fromSym.id) && next.get(fromSym.id)?.resolution !== "exact" && res === "exact") {
					depsMap.set(fromSym.id, {
						symbol: fromSym,
						depth: level,
						resolution: "exact",
						via: targetInfo.symbol,
						seed: targetInfo.seed,
						line: row.line,
					});
					next.set(fromSym.id, { symbol: fromSym, seed: targetInfo.seed, resolution: "exact" });
				}
			}

			frontier = next;
		}

		const byLocation = (
			a: { depth: number; path: string; line: number },
			b: { depth: number; path: string; line: number },
		) => a.depth - b.depth || a.path.localeCompare(b.path) || a.line - b.line;

		const allDeps = [...depsMap.values()].sort((a, b) =>
			byLocation(
				{ depth: a.depth, path: a.symbol.path, line: a.symbol.startLine },
				{ depth: b.depth, path: b.symbol.path, line: b.symbol.startLine },
			),
		);
		const allTests = [...testsMap.values()].sort((a, b) =>
			byLocation(
				{ depth: a.depth, path: a.test.path, line: a.test.startLine },
				{ depth: b.depth, path: b.test.path, line: b.test.startLine },
			),
		);

		return {
			files: resolvedFiles,
			missing,
			dependents: allDeps.filter((d) => d.resolution === "exact"),
			inferredDependents: allDeps.filter((d) => d.resolution !== "exact"),
			tests: allTests.filter((t) => t.resolution === "exact"),
			inferredTests: allTests.filter((t) => t.resolution !== "exact"),
			sharedSetup: [...setupMap.values()].sort((a, b) =>
				byLocation({ depth: a.depth, path: a.path, line: a.line }, { depth: b.depth, path: b.path, line: b.line }),
			),
			fallbacks: [...fallbackMap.values()].sort((a, b) =>
				byLocation(
					{ depth: a.depth, path: a.fallback.path, line: a.fallback.startLine },
					{ depth: b.depth, path: b.fallback.path, line: b.fallback.startLine },
				),
			),
		};
	}

	/**
	 * Files a user-supplied path refers to: an exact path, a unique path suffix
	 * (`repo.ts`), or every file under a directory.
	 */
	matchFiles(text: string): FileInfo[] {
		const path = text.trim().replace(/^\.\//, "").replace(/\/$/, "");
		const all = this.files();
		const exact = all.filter((f) => f.path === path);
		if (exact.length > 0) return exact;
		const suffix = all.filter((f) => f.path.endsWith(`/${path}`));
		if (suffix.length > 0) return suffix;
		return all.filter((f) => path === "" || f.path.startsWith(`${path}/`));
	}

	/** Source blocks for every symbol matching the query terms, grouped by file. */
	explore(input: { query: string; maxFiles?: number }): ExploreFile[] {
		const ranked = this.rankByTerms(input.query, 200);
		const byFile = new Map<string, { score: number; symbols: SymbolInfo[] }>();
		for (const { symbol, score } of ranked) {
			const group = byFile.get(symbol.path) ?? { score: 0, symbols: [] };
			// The best match decides; many weak matches only break ties.
			group.score = Math.max(group.score, score) + score * 0.1;
			group.symbols.push(symbol);
			byFile.set(symbol.path, group);
		}
		const files: ExploreFile[] = [];
		const ordered = [...byFile].sort((a, b) => b[1].score - a[1].score).slice(0, input.maxFiles ?? 12);
		for (const [path, group] of ordered) {
			const blocks: ExploreFile["blocks"] = [];
			const covered: [number, number][] = [];
			// Smallest blocks first, so a matched method wins over its whole class.
			for (const symbol of group.symbols.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))) {
				if (covered.some(([s, e]) => symbol.startLine >= s && symbol.endLine <= e)) continue;
				const code = this.code(symbol);
				if (!code) continue;
				covered.push([symbol.startLine, symbol.endLine]);
				blocks.push({ symbol, code });
			}
			blocks.sort((a, b) => a.symbol.startLine - b.symbol.startLine);
			if (blocks.length > 0) files.push({ path, blocks });
		}
		return files;
	}

	files(input: { path?: string; pattern?: string } = {}): FileInfo[] {
		const rows = this.db
			.query<FileInfo, []>(
				`SELECT f.path, f.lang, f.lines, f.error, (SELECT COUNT(*) FROM symbols s WHERE s.file_id = f.id) AS symbols
				 FROM files f ORDER BY f.path`,
			)
			.all();
		const prefix = input.path?.replace(/^\.\//, "").replace(/\/$/, "");
		const glob = input.pattern ? new Bun.Glob(input.pattern) : undefined;
		return rows.filter(
			(f) => (!prefix || f.path === prefix || f.path.startsWith(`${prefix}/`)) && (!glob || glob.match(f.path)),
		);
	}

	// ── internals ──────────────────────────────────────────────────────────

	private rankByTerms(text: string, limit = 50): { symbol: SymbolInfo; score: number }[] {
		const terms = extractTerms(text);
		// Per symbol, the best points each word earned: "updated" and its stem "updat" are one word.
		const scores = new Map<number, { symbol: SymbolInfo; byRoot: Map<string, number>; path: number }>();
		const entryFor = (symbol: SymbolInfo) => {
			let entry = scores.get(symbol.id);
			if (!entry) {
				entry = { symbol, byRoot: new Map(), path: 0 };
				scores.set(symbol.id, entry);
			}
			return entry;
		};
		for (const { term, root, exactWeight } of terms) {
			const weak = WEAK_WORDS.has(term);
			for (const s of this.symbolsWhere("s.name LIKE ?1 ESCAPE '\\'", [`%${escapeLike(term)}%`], 300)) {
				const name = s.name.toLowerCase();
				const points = name === term ? exactWeight : weak ? 1 : name.startsWith(term) ? 5 : 2;
				const byRoot = entryFor(s).byRoot;
				byRoot.set(root, Math.max(byRoot.get(root) ?? 0, points));
			}
			if (weak) continue;
			for (const s of this.symbolsWhere(
				"f.path LIKE ?1 ESCAPE '\\' AND s.parent_id IS NULL",
				[`%${escapeLike(term)}%`],
				100,
			)) {
				entryFor(s).path = 1;
			}
		}
		const candidates = [...scores.values()].map(({ symbol, byRoot, path }) => {
			let score = path + (KIND_WEIGHT[symbol.kind] ?? 0);
			for (const points of byRoot.values()) score += points;
			// A symbol matching several of the task's words beats one matching a single word well.
			score += 4 * Math.max(0, byRoot.size - 1);
			// "indexer sync" should prefer Indexer.sync over any other sync. Only for methods:
			// a field inherits nothing useful from its class name.
			if (symbol.kind === "method") {
				const owner = symbol.qualifiedName.slice(0, -symbol.name.length).toLowerCase();
				for (const { term } of terms) if (owner.includes(term)) score += 6;
			}
			return { symbol, score };
		});
		candidates.sort((a, b) => b.score - a.score);
		const top = candidates.slice(0, limit);
		// Well-connected symbols are better entry points.
		const degree = this.db.prepare<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM refs WHERE target_id = ?");
		for (const entry of top) entry.score += Math.log2(1 + (degree.get(entry.symbol.id)?.n ?? 0));
		return top.sort((a, b) => b.score - a.score);
	}

	private best(hits: SymbolInfo[]): Lookup {
		const sorted = [...hits].sort(
			(a, b) => (KIND_WEIGHT[b.kind] ?? 0) + Number(b.exported) - ((KIND_WEIGHT[a.kind] ?? 0) + Number(a.exported)),
		);
		return { symbol: sorted[0], alternatives: sorted.slice(1, 6) };
	}

	private memberIds(id: number): number[] {
		return this.db
			.query<{ id: number }, [number]>("SELECT id FROM symbols WHERE parent_id = ?")
			.all(id)
			.map((r) => r.id);
	}

	private filesWithTests(fileIds: number[]): Set<number> {
		const found = new Set<number>();
		for (const chunk of chunks(fileIds, 500)) {
			const marks = chunk.map(() => "?").join(",");
			const rows = this.db
				.query<{ fileId: number }, number[]>(
					`SELECT file_id AS fileId FROM symbols WHERE file_id IN (${marks}) AND kind IN ('suite', 'test', 'hook')
					 UNION SELECT file_id FROM test_fallbacks WHERE file_id IN (${marks})`,
				)
				.all(...chunk, ...chunk);
			for (const row of rows) found.add(row.fileId);
		}
		return found;
	}

	private byIds(ids: number[]): SymbolInfo[] {
		const out: SymbolInfo[] = [];
		for (const chunk of chunks(ids, 500)) {
			out.push(...this.symbolsWhere(`s.id IN (${chunk.join(",")})`, [], chunk.length));
		}
		const order = new Map(ids.map((id, i) => [id, i]));
		return out.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
	}

	private symbolsWhere(where: string, params: string[], limit: number): SymbolInfo[] {
		return this.db
			.query<RawSymbol, string[]>(
				`SELECT ${SYMBOL_COLUMNS} FROM symbols s JOIN files f ON f.id = s.file_id WHERE ${where} LIMIT ${limit}`,
			)
			.all(...params)
			.map((s) => ({ ...s, exported: s.exported === 1 }));
	}

	private buildPath(prev: Map<number, TraceLink | null>, to: SymbolInfo): TraceStep[] | undefined {
		const links: TraceLink[] = [];
		for (let link = prev.get(to.id); link; link = prev.get(link.from)) links.push(link);

		const ids = new Set(links.flatMap(({ from, source }) => [from, source]));
		const symbols = new Map(this.byIds([...ids]).map((s) => [s.id, s]));
		const steps: TraceStep[] = [{ symbol: to, line: null }];
		for (const { from, source, line } of links) {
			const symbol = symbols.get(from);
			const referrer = symbols.get(source);
			if (!symbol || !referrer) return undefined;
			steps.push({ symbol, line, via: source === from ? undefined : referrer });
		}
		return steps.reverse();
	}
}

const SEED_COLUMNS = "s.id, s.name, s.kind, s.parent_id IS NOT NULL AS member, f.lang = 'php' AS php";

interface SeedRow {
	id: number;
	name: string;
	kind: string;
	member: number;
	php: number;
}

interface PossibleRow {
	path: string;
	name: string;
	kind: string;
	fromId: number | null;
	fileId: number;
	member: number;
	php: number;
}

interface FallbackRow {
	id: number;
	path: string;
	suiteId: number | null;
	kind: TestFallbackKind;
	reason: TestFallbackReason;
	runner: string;
	startLine: number;
	endLine: number;
}

function ancestorSuites(symbol: SymbolInfo, byId: Map<number, SymbolInfo>): SymbolInfo[] {
	const chain: SymbolInfo[] = [];
	const visited = new Set<number>([symbol.id]);
	let current = symbol.parentId;
	while (current !== null && !visited.has(current)) {
		visited.add(current);
		const parent = byId.get(current);
		if (!parent) break;
		if (parent.kind === "suite") chain.unshift(parent);
		current = parent.parentId;
	}
	return chain;
}

function innermostFallback(fallbacks: TestFallbackInfo[], line: number): TestFallbackInfo | undefined {
	let best: TestFallbackInfo | undefined;
	for (const fb of fallbacks) {
		if (line < fb.startLine || line > fb.endLine) continue;
		if (!best || fb.endLine - fb.startLine < best.endLine - best.startLine) best = fb;
	}
	return best;
}

function normalizeInputPath(raw: string): string {
	return raw.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
}

function combineResolution(a: Resolution, b: Resolution): Resolution {
	return a === "exact" && b === "exact" ? "exact" : a === "inferred" || b === "inferred" ? "inferred" : b;
}

interface EdgeRow extends Partial<RawSymbol> {
	edgeKind: string;
	line: number;
	refName: string;
	resolution: Resolution;
	refPath: string;
}

function toEdge(row: EdgeRow): Edge {
	const symbol =
		row.id != null
			? ({
					id: row.id,
					name: row.name,
					qualifiedName: row.qualifiedName,
					kind: row.kind,
					path: row.path,
					lang: row.lang,
					startLine: row.startLine,
					endLine: row.endLine,
					signature: row.signature,
					exported: row.exported === 1,
					parentId: row.parentId ?? null,
				} as SymbolInfo)
			: null;
	return {
		symbol,
		name: row.refName,
		path: row.refPath,
		line: row.line,
		kind: row.edgeKind,
		resolution: row.resolution,
	};
}

function edgeLabel(edge: Edge): string {
	return edge.symbol ? edge.symbol.qualifiedName : `${edge.path} (file level)`;
}

/** Task text → search terms. Identifiers keep a high exact-match weight; their parts a lower one. */
export function extractTerms(text: string): { term: string; root: string; exactWeight: number }[] {
	const terms = new Map<string, { root: string; exactWeight: number }>();
	const add = (term: string, weight: number, root = term) => {
		const lower = term.toLowerCase();
		if (lower.length < 3 || STOPWORDS.has(lower)) return;
		const exactWeight = Math.max(terms.get(lower)?.exactWeight ?? 0, WEAK_WORDS.has(lower) ? 4 : weight);
		terms.set(lower, { root: terms.get(lower)?.root ?? root.toLowerCase(), exactWeight });
	};
	for (const token of text.split(/[^A-Za-z0-9_$\\]+/)) {
		if (!token) continue;
		const isIdentifier = /[a-z][A-Z]|_|\\/.test(token);
		for (const segment of token.split("\\")) add(segment, isIdentifier ? 15 : 10);
		const parts = token.split(/(?<=[a-z0-9])(?=[A-Z])|[_\\]+/);
		if (parts.length > 1) for (const part of parts) add(part, 6);
		// Crude stemming for prose: "updated" also finds updateCart, "caching" finds cache.
		if (!isIdentifier && token.length >= 5) {
			const stem = token.toLowerCase().replace(/(ing|ed|es|s)$/, "");
			if (stem.length >= 4 && stem !== token.toLowerCase()) add(stem, 6, token);
		}
	}
	return [...terms].slice(0, 16).map(([term, { root, exactWeight }]) => ({ term, root, exactWeight }));
}

function escapeLike(text: string): string {
	return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function chunks<T>(items: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}
