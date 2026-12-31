/** One version of one document, as its source returned it. */
export interface Document {
	/** Kind of source. With `id` it says which document this is, and the id need not be a path. */
	source: "file";
	/** Project-relative path for `file`. */
	id: string;
	format: "markdown" | "mdx";
	/** Identifies the exact bytes that `lines` came from. */
	revision: string;
	lines: string[];
}

/** Documents cannot be searched, or not in the way that was asked. The message is for the user. */
export class DocumentsError extends Error {}

/** The lines that blocks and citations count: LF, CRLF or CR endings, without a byte order mark. */
export function toLines(text: string): string[] {
	return text.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
}

export function isBlank(line: string): boolean {
	return /^[ \t]*$/.test(line);
}

/** The text after its indentation. `trimStart` also drops characters that Markdown keeps as text. */
export function dropIndent(line: string): string {
	return line.replace(/^[ \t]+/, "");
}

/** At most `max` characters, with `…` if it was longer. Never half an emoji. */
export function shorten(text: string, max: number): string {
	if (text.length <= max) return text;
	const cut = text.slice(0, Math.max(0, max - 1));
	return `${/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
}

/** Drops trailing `chars`. A regex anchored only at the end is quadratic on long runs. */
export function dropEnd(text: string, chars: string): string {
	let end = text.length;
	while (end > 0 && chars.includes(text[end - 1] as string)) end--;
	return text.slice(0, end);
}
