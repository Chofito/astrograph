import { createHash } from "node:crypto";
import { type Document, dropEnd, isBlank } from "./document";

/**
 * A citation is one string that people save in their own files, so it has to outlive the search
 * engine and the splitting rules. DECISIONS.md explains each choice.
 *
 *   agcite1:file:docs/rooms.md:L5-6:turnover.3f1c:3f1c0a9be2d4:t1.35.<32 hex>.<4 hex>
 *   version source id          lines heading.trail revision    normalization.bytes.digest.check
 *
 * The digest finds the text. Id, lines and heading only say where to look first. A digest that matches
 * does not prove that the text still means the same: DECISIONS.md says what else to check.
 */
export interface Citation {
	source: "file";
	/** Project-relative path for `file`. */
	id: string;
	/** 1-based, inclusive. Exact while the revision is the same, a hint after that. */
	start: number;
	end: number;
	/** Slug of the innermost heading, possibly cut or empty. */
	heading: string;
	/** Short digest of every heading above the span. If it differs, the context changed. */
	trail: string;
	revision: string;
	/** UTF-8 size of the normalized span. */
	bytes: number;
	digest: string;
}

/** A string that cannot be used as a citation. Says nothing about the state of the text it cites. */
export class CitationError extends Error {}

/** Bump when the fields change. A new source or normalization has its own name instead. */
const VERSION = "1";
const SOURCE = "file";
const NORMALIZATION = "t1";
/** The heading takes what is left of this length. The other fields are never cut. */
const TARGET_LENGTH = 120;

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/**
 * Normalization `t1`: Unicode NFC, no spaces or tabs at the end of a line, and LF after every line,
 * also the last. A span starts and ends on a non-blank line.
 */
export function spanDigest(lines: readonly string[], start: number, end: number): { bytes: number; digest: string } {
	const [first, last] = [lines[start - 1], lines[end - 1]];
	if (end < start || first === undefined || last === undefined || isBlank(first) || isBlank(last)) {
		throw new RangeError(`lines ${start}-${end} do not start and end on text`);
	}
	const text = lines
		.slice(start - 1, end)
		.map((line) => `${dropEnd(line.normalize("NFC"), " \t")}\n`)
		.join("");
	return { bytes: Buffer.byteLength(text), digest: sha256(text).slice(0, 32) };
}

/**
 * Four digits of the headings above a span, outermost first. Each one in NFC, with single spaces and
 * none around it, and ended by LF, so that no other list of headings gives the same text. A signal for
 * the reader and not a proof: one change in 65,536 goes unnoticed.
 */
function trailDigest(trail: readonly string[]): string {
	const headings = trail.map((heading) => {
		const text = heading.normalize("NFC").replace(/[ \t\r\n]+/g, " ");
		return `${text.replace(/^ | $/g, "")}\n`;
	});
	return sha256(headings.join("")).slice(0, 4);
}

/**
 * Cites any span of a document. A block is one, but the span does not have to be a block. `trail` has
 * the headings above its first line.
 */
export function cite(document: Document, span: { start: number; end: number; trail: readonly string[] }): Citation {
	const { start, end, trail } = span;
	const { source, id, revision } = document;
	const digest = spanDigest(document.lines, start, end);
	const citation = { source, id, start, end, heading: "", trail: trailDigest(trail), revision, ...digest };
	const room = Math.max(0, TARGET_LENGTH - formatCitation(citation).length);
	return { ...citation, heading: slug(trail.at(-1) ?? "", room) };
}

/** Unaccented ASCII words joined by `-`, cut between words. Empty for other scripts. */
function slug(text: string, room: number): string {
	const words = text
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.match(/[a-z0-9]+/g);
	let out = "";
	for (const word of words ?? []) {
		const next = out ? `${out}-${word}` : word;
		if (next.length > room) break;
		out = next;
	}
	return out;
}

/**
 * Percent-encodes everything except `/` that YAML, a shell or Markdown could interpret, also a `_`
 * that is not inside a word, because Markdown reads it as emphasis.
 */
function encodeId(id: string): string {
	const hex = (char: string) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`;
	// The neighbors of a `_` are looked at before encoding: `%2F` ends in a letter, `/` does not.
	return id.replace(/_|[^_/]+/g, (part, at: number) => {
		if (part !== "_") return encodeURIComponent(part).replace(/[!'()*~]/g, hex);
		return /[A-Za-z0-9]/.test(id[at - 1] ?? "") && /[A-Za-z0-9]/.test(id[at + 1] ?? "") ? "_" : hex("_");
	});
}

/** Covers everything after the id. The id stays out, so that a renamed folder can be replaced everywhere. */
function check(afterId: string): string {
	return sha256(afterId).slice(0, 4);
}

export function formatCitation(c: Citation): string {
	// Without the `L`, renderers with emoji turn `:100:` into one.
	const lines = c.start === c.end ? `L${c.start}` : `L${c.start}-${c.end}`;
	const span = `${NORMALIZATION}.${c.bytes}.${c.digest}`;
	const afterId = [lines, `${c.heading}.${c.trail}`, c.revision, span].join(":");
	return `agcite${VERSION}:${c.source}:${encodeId(c.id)}:${afterId}.${check(afterId)}`;
}

export function parseCitation(text: string): Citation {
	const raw = text.trim();
	const version = raw.match(/^agcite(\d+):/)?.[1];
	if (!version) throw new CitationError("not a citation: it has to start with `agcite1:`");
	// Before anything else: the fields of another version may mean something different.
	if (version !== VERSION) {
		throw new CitationError(
			`this citation has version ${version} and this Astrograph reads version ${VERSION}; update Astrograph to check it`,
		);
	}
	const [, source, , , , , span] = raw.split(":");
	if (source && source !== SOURCE) throw unknown("source", source, SOURCE);
	const normalization = span?.match(/^([a-z][a-z0-9-]*)\./)?.[1];
	if (normalization && normalization !== NORMALIZATION) throw unknown("normalization", normalization, NORMALIZATION);

	const match = raw.match(
		/^agcite1:file:([^:\s]+):(L([1-9]\d{0,8})(?:-([1-9]\d{0,8}))?:([a-z0-9-]*)\.([0-9a-f]{4}):([0-9a-f]{12}):t1\.([1-9]\d{0,8})\.([0-9a-f]{32}))\.([0-9a-f]{4})$/,
	);
	const [
		,
		encodedId = "",
		afterId = "",
		first,
		last = first,
		heading = "",
		trail = "",
		revision = "",
		bytes,
		digest = "",
	] = match ?? [];
	const id = decodeId(encodedId);
	if (!match || !id || Number(last) < Number(first) || check(afterId) !== match.at(-1)) {
		throw new CitationError("damaged citation: a part is missing or altered; copy it again from where it was saved");
	}
	if (id.split("/").some((part) => part === "" || part === "." || part === "..")) {
		throw new CitationError(`the citation points outside the project: ${id}`);
	}
	const [start, end] = [Number(first), Number(last)];
	return { source: SOURCE, id, start, end, heading, trail, revision, bytes: Number(bytes), digest };
}

function unknown(what: string, name: string, known: string): CitationError {
	return new CitationError(
		`the ${what} \`${name}\` of this citation is not one this Astrograph reads (${known}); update Astrograph to check it`,
	);
}

/** Undefined for a broken escape or a NUL. */
function decodeId(encoded: string): string | undefined {
	try {
		const id = decodeURIComponent(encoded);
		return id.includes("\0") ? undefined : id;
	} catch {
		return undefined;
	}
}
