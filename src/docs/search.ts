import { posix } from "node:path";
import { type Document, DocumentsError, shorten } from "./document";
import { type Block, splitMarkdown } from "./markdown";
import { termsOf, wordsOf } from "./words";
import type { WorkingTree } from "./worktree";

const MAX_QUERIES = 5;
/** BM25: how fast a repeated word stops counting, and how much a long block is held against it. */
const K1 = 1.2;
const B = 0.75;
/** Reciprocal rank fusion: a high value favors blocks that several queries find. */
const RANK_OFFSET = 60;

export interface DocumentHit {
	document: Document;
	block: Block;
	/** Headings above the block, after the title of the page. */
	headings: string[];
}

export interface DocumentSearch {
	/** Path that the search was limited to, without `./` or a final `/`. Empty for the whole project. */
	within: string;
	/** Tracked documents in the project, and those under `within`. */
	tracked: number;
	candidates: number;
	/** How many documents were not read, by reason. */
	refused: Map<string, number>;
	/** False if the queries only had words that are in every text. Then nothing was read. */
	searchable: boolean;
	/** Every block with a word of any query, best first. */
	hits: DocumentHit[];
	/** How much a piece of text says about the queries: rare words weigh more, and each counts once. */
	weigh(text: string): number;
}

interface Candidate extends DocumentHit {
	length: number;
	/** How often it has each query term. */
	counts: Map<number, number>;
}

/**
 * Finds the blocks that have the words of the queries. Each query makes its own BM25 ranking and the
 * rankings are fused, so a query with poor words does not spoil a good one. Reads every document in
 * every call and keeps nothing.
 */
export function searchDocuments(tree: WorkingTree, queries: string[], path = ""): DocumentSearch {
	if (!queries.some((query) => query.trim())) throw new DocumentsError("docs needs at least one query");
	if (queries.length > MAX_QUERIES) {
		throw new DocumentsError(
			`docs takes at most ${MAX_QUERIES} queries, not ${queries.length}; put each query of several words in quotes`,
		);
	}
	const within = posix
		.normalize(path || ".")
		.replace(/\/+$/, "")
		.replace(/^\.$/, "");
	if (posix.isAbsolute(within || path) || /^\.\.(?:\/|$)/.test(within)) {
		throw new DocumentsError(`\`in\` is a path inside the project, relative to its root, not "${shorten(path, 80)}"`);
	}
	const paths = tree.paths.filter((path) => !within || path === within || path.startsWith(`${within}/`));

	const ids = new Map<string, number>();
	const wanted = queries.map((query) => {
		const terms = new Set([...wordsOf(query)].flatMap(termsOf));
		return [...terms].map((term) => {
			const id = ids.get(term) ?? ids.size;
			ids.set(term, id);
			return id;
		});
	});
	const count = wordCounter(ids);

	const refused = new Map<string, number>();
	const blocks: Candidate[] = [];
	for (const path of ids.size > 0 ? paths : []) {
		const document = tree.read(path);
		if ("refused" in document) refused.set(document.refused, (refused.get(document.refused) ?? 0) + 1);
		else for (const block of searchedBlocks(document)) blocks.push({ ...block, ...count(block) });
	}

	const averageLength = blocks.reduce((sum, block) => sum + block.length, 0) / blocks.length;
	const weights = Array.from(ids, ([, id]) => {
		const having = blocks.reduce((sum, block) => sum + (block.counts.has(id) ? 1 : 0), 0);
		return Math.log(1 + (blocks.length - having + 0.5) / (having + 0.5));
	});
	const fused = new Map<number, number>();
	for (const terms of wanted) {
		const ranking: { index: number; score: number }[] = [];
		blocks.forEach(({ counts, length }, index) => {
			let score = 0;
			for (const id of terms) {
				const n = counts.get(id);
				if (!n) continue;
				score += ((weights[id] as number) * n * (K1 + 1)) / (n + K1 * (1 - B + (B * length) / averageLength));
			}
			if (score > 0) ranking.push({ index, score });
		});
		ranking.sort((a, b) => b.score - a.score || a.index - b.index);
		ranking.forEach(({ index }, rank) => {
			fused.set(index, (fused.get(index) ?? 0) + 1 / (RANK_OFFSET + rank + 1));
		});
	}

	return {
		within,
		tracked: tree.paths.length,
		candidates: paths.length,
		refused,
		searchable: ids.size > 0,
		// `blocks` is in the order of paths and lines, which decides between equal scores.
		hits: [...fused].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([index]) => blocks[index] as Candidate),
		weigh: (text) => [...count.words(text).counts.keys()].reduce((sum, id) => sum + (weights[id] as number), 0),
	};
}

/** The blocks that can be a result. A heading is found through the text below it, if it has any. */
function searchedBlocks(document: Document): DocumentHit[] {
	const blocks = splitMarkdown(document.lines, document.format).filter(({ kind }) => kind !== "rule" && kind !== "esm");
	const title = pageTitle(document, blocks[0]);
	return blocks.flatMap((block, i) => {
		const next = blocks[i + 1];
		const isHeading = block.kind === "heading";
		if (isHeading && next && (next.kind !== "heading" || next.trail.length > block.trail.length)) return [];
		const above = isHeading ? block.trail.slice(0, -1) : block.trail;
		return [{ document, block, headings: title && title !== above[0] ? [title, ...above] : above }];
	});
}

/** Documentation sites keep the title of a page in its front matter. */
function pageTitle(document: Document, first: Block | undefined): string | undefined {
	if (first?.kind !== "frontmatter") return undefined;
	for (const line of document.lines.slice(first.start, first.end - 1)) {
		const title = /^title:[ \t]+(.*)$/.exec(line)?.[1]?.trim();
		if (title) return title.replace(/^(["'])(.*)\1$/, "$2");
	}
	return undefined;
}

/** Counts words in the terms of the queries. Each different word is analyzed once per search. */
function wordCounter(ids: Map<string, number>) {
	type Count = Pick<Candidate, "length" | "counts">;
	const known = new Map<string, { length: number; ids: number[] }>();
	const add = (text: string, total: Count) => {
		for (const word of wordsOf(text)) {
			let found = known.get(word);
			if (!found) {
				const terms = termsOf(word);
				found = { length: terms.length, ids: terms.flatMap((term) => ids.get(term) ?? []) };
				known.set(word, found);
			}
			total.length += found.length;
			for (const id of found.ids) total.counts.set(id, (total.counts.get(id) ?? 0) + 1);
		}
	};
	const words = (...texts: string[]): Count => {
		const total: Count = { length: 0, counts: new Map() };
		for (const text of texts) add(text, total);
		return total;
	};
	return Object.assign(
		({ document, block, headings }: DocumentHit) =>
			words(...headings, ...document.lines.slice(block.start - 1, block.end)),
		{ words },
	);
}
