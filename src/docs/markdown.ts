import { type Document, dropEnd, dropIndent, isBlank } from "./document";

export type BlockKind =
	| "frontmatter"
	| "heading"
	| "paragraph"
	| "item"
	| "quote"
	| "code"
	| "table"
	| "html"
	| "rule"
	| "esm"
	| "jsx";

export interface Block {
	kind: BlockKind;
	/** 1-based, inclusive. Both lines have text. */
	start: number;
	end: number;
	/** Headings above the block, outermost first, as written. A heading includes itself. */
	trail: string[];
}

/** What starts at a line, and the index of its last line. */
interface Part {
	kind: BlockKind;
	end: number;
	heading?: { level: number; text: string };
}

const HEADING = /^(#{1,6})(?=[ \t]|$)/;
const RULE = /^([-*_])[ \t]*(?:\1[ \t]*){2,}$/;
const ITEM = /^(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$)/;
/** An item that may follow a paragraph line without a blank line between them. */
const INTERRUPTING_ITEM = /^(?:[-*+]|1[.)])[ \t]+[^ \t]/;
const SETEXT = /^(?:=+|-+)[ \t]*$/;
const DELIMITER_ROW = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
/** Quote and item markers in front of the text of a nested line. */
const NESTED_MARKERS = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$)))*[ \t]*/;

/** HTML that runs to a closing mark, also across blank lines. */
const HTML_UNTIL: [RegExp, RegExp][] = [
	[/^<(?:script|pre|style|textarea)(?=[ \t>]|$)/i, /<\/(?:script|pre|style|textarea)>/i],
	[/^<!--/, /-->/],
	[/^<\?/, /\?>/],
	[/^<![a-z]/i, />/],
	[/^<!\[CDATA\[/, /\]\]>/],
];
/** Tags that start an HTML block whatever follows them. It runs to a blank line. */
const HTML_BLOCK =
	/^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[ \t>]|\/>|$)/i;
/** Any other tag, alone on its line. It cannot interrupt a paragraph. */
const HTML_TAG =
	/^<(?:\/[a-z][a-z0-9-]*[ \t]*|[a-z][a-z0-9-]*(?:[ \t]+[a-z_:][\w.:-]*(?:[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*[ \t]*\/?)>[ \t]*$/i;
const JSX = /^(?:<[A-Za-z_$/>]|\{)/;
const ESM = /^(?:import|export)(?=[ \t{*]|$)/;
const JSX_COMMENT = /^\{[ \t]*\/\*/;
/**
 * Characters that a document may spend on brackets that do not close. Without a limit, many of them
 * would each read the file to its end.
 */
const BRACKET_BUDGET = 1_000_000;

/**
 * Splits a document into blocks by reading lines, without building a tree. Block boundaries follow
 * CommonMark and GFM tables. Each top-level list item is a block, so that adding an item does not
 * touch the others. In MDX, imports, exports and JSX are only delimited: nothing is evaluated.
 *
 * Every non-blank line belongs to exactly one block.
 */
export function splitMarkdown(lines: readonly string[], format: Document["format"]): Block[] {
	const mdx = format === "mdx";
	const budget = { left: BRACKET_BUDGET };
	const blocks: Block[] = [];
	let headings: { level: number; text: string }[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (isBlank(lines[i] as string)) continue;
		const { kind, end, heading } = (i === 0 && frontmatter(lines)) || partAt(lines, i, mdx, budget);
		if (heading) headings = [...headings.filter((h) => h.level < heading.level), heading];
		blocks.push({ kind, start: i + 1, end: end + 1, trail: headings.map((h) => h.text) });
		i = end;
	}
	return blocks;
}

function frontmatter(lines: readonly string[]): Part | undefined {
	const isFence = (line: string | undefined) => line !== undefined && /^---[ \t]*$/.test(line);
	const isKey = (line: string) => /^(?:#|[^ \t].*?:(?:[ \t]|$))/.test(line);
	if (!isFence(lines[0]) || !(isFence(lines[1]) || isKey(lines[1] ?? ""))) return undefined;
	const end = findFrom(lines, 1, isFence);
	// Prose between two horizontal rules is not front matter. YAML has only keys, comments, list
	// entries and closing brackets at the margin.
	const isYaml = (line: string) => isBlank(line) || isKey(line) || /^(?:[ \t\]}]|-(?:[ \t]|$))/.test(line);
	return end > 0 && lines.slice(1, end).every(isYaml) ? { kind: "frontmatter", end } : undefined;
}

function partAt(lines: readonly string[], start: number, mdx: boolean, budget: { left: number }): Part {
	const line = lines[start] as string;
	const indent = indentOf(line);
	const text = dropIndent(line);
	// MDX has no indented code.
	if (indent >= 4 && !mdx) return { kind: "code", end: indentedEnd(lines, start) };

	const fence = openFence(text);
	if (fence) {
		const close = findFrom(lines, start + 1, (l) => (mdx || indentOf(l) < 4) && closesFence(dropIndent(l), fence));
		return { kind: "code", end: close > 0 ? close : lastText(lines, lines.length - 1) };
	}
	const level = HEADING.exec(text)?.[1]?.length;
	if (level) return { kind: "heading", end: start, heading: { level, text: headingText(text.slice(level)) } };
	if (RULE.test(text)) return { kind: "rule", end: start };
	if (text.startsWith(">")) return { kind: "quote", end: quoteEnd(lines, start, mdx) };
	const marker = ITEM.exec(text)?.[0].length;
	if (marker) return { kind: "item", end: itemEnd(lines, start, indent + marker, text.slice(marker), mdx) };
	if (mdx && ESM.test(line)) return { kind: "esm", end: bracketsEnd(lines, start, false, budget) };
	const html = htmlEnd(lines, start, text, mdx);
	if (html !== undefined) return { kind: "html", end: html };
	if (mdx && JSX.test(text)) return { kind: "jsx", end: bracketsEnd(lines, start, true, budget) };
	if (isTable(lines, start, mdx)) return { kind: "table", end: tableEnd(lines, start, mdx) };
	return paragraph(lines, start, mdx);
}

function paragraph(lines: readonly string[], start: number, mdx: boolean): Part {
	let end = start;
	for (let i = start + 1; i < lines.length; i++) {
		const line = lines[i] as string;
		const text = dropIndent(line);
		if ((mdx || indentOf(line) < 4) && SETEXT.test(text)) {
			const title = lines.slice(start, i).map((l) => dropIndent(dropEnd(l, " \t")));
			return { kind: "heading", end: i, heading: { level: text[0] === "=" ? 1 : 2, text: title.join(" ") } };
		}
		if (isBlank(line) || interrupts(line, INTERRUPTING_ITEM, mdx) || isTable(lines, i, mdx)) break;
		end = i;
	}
	return { kind: "paragraph", end };
}

/** Whether `line` starts another block although no blank line comes before it. */
function interrupts(line: string, item: RegExp, mdx: boolean): boolean {
	if (!mdx && indentOf(line) >= 4) return false;
	const text = dropIndent(line);
	return (
		text.startsWith(">") ||
		HEADING.test(text) ||
		openFence(text) !== undefined ||
		RULE.test(text) ||
		item.test(text) ||
		(!mdx && (HTML_BLOCK.test(text) || HTML_UNTIL.some(([open]) => open.test(text))))
	);
}

/** An item owns the lines indented to its text, and the lines that continue its last paragraph. */
function itemEnd(lines: readonly string[], start: number, marker: number, rest: string, mdx: boolean): number {
	const padding = indentOf(rest, marker);
	const width = marker + (isBlank(rest) || padding > 4 ? 1 : padding);
	// An item whose first line is empty cannot continue after a blank line.
	if (isBlank(rest) && isBlank(lines[start + 1] ?? "")) return start;
	const continues = paragraphTracker();
	let open = continues(rest);
	let end = start;
	for (let i = start + 1; i < lines.length; i++) {
		const line = lines[i] as string;
		if (isBlank(line)) {
			open = false;
			continue;
		}
		if (indentOf(line) >= width) open = continues(line);
		else if (!open || interrupts(line, ITEM, mdx)) break;
		end = i;
	}
	return end;
}

function quoteEnd(lines: readonly string[], start: number, mdx: boolean): number {
	const continues = paragraphTracker();
	let open = false;
	let end = start;
	for (let i = start; i < lines.length; i++) {
		const line = lines[i] as string;
		const text = dropIndent(line);
		if (text.startsWith(">") && (mdx || indentOf(line) < 4)) open = continues(text.slice(1));
		else if (!open || isBlank(line) || interrupts(line, ITEM, mdx)) break;
		end = i;
	}
	return end;
}

/** Follows the text inside an item or a quote: after each line, whether it ends in an open paragraph. */
function paragraphTracker(): (content: string) => boolean {
	let fence: string | undefined;
	/** Quote markers in front of the open fence. A line with fewer of them has left the quote and the fence. */
	let depth = 0;
	return (content) => {
		if (fence) {
			let inner = dropIndent(content);
			let level = 0;
			for (; level < depth && inner.startsWith(">"); level++) inner = dropIndent(inner.slice(1));
			if (level === depth) {
				if (closesFence(inner, fence)) fence = undefined;
				return false;
			}
		}
		const markers = NESTED_MARKERS.exec(content)?.[0] ?? "";
		const text = content.slice(markers.length);
		fence = openFence(text);
		depth = markers.split(">").length - 1;
		return !fence && text !== "" && !HEADING.test(text) && !RULE.test(dropIndent(content));
	};
}

function openFence(text: string): string | undefined {
	const match = /^(?:(`{3,})[^`]*$|(~{3,}))/.exec(text);
	return match?.[1] ?? match?.[2];
}

function closesFence(text: string, fence: string): boolean {
	const bare = dropEnd(text, " \t");
	return bare.length >= fence.length && dropEnd(bare, fence[0] as string) === "";
}

function headingText(rest: string): string {
	const text = dropIndent(dropEnd(rest, " \t"));
	const bare = dropEnd(text, "#");
	return bare === "" || isBlank(bare.at(-1) as string) ? dropEnd(bare, " \t") : text;
}

/** GFM: a header row, then a delimiter row with the same number of cells. */
function isTable(lines: readonly string[], i: number, mdx: boolean): boolean {
	const header = lines[i] as string;
	const next = lines[i + 1] ?? "";
	const delimiter = dropIndent(next);
	if (!mdx && indentOf(next) >= 4) return false;
	if (!delimiter.includes("|") || !header.includes("|") || !DELIMITER_ROW.test(delimiter)) return false;
	return cellCount(header) === cellCount(delimiter);
}

function cellCount(row: string): number {
	const text = dropIndent(dropEnd(row, " \t"));
	const pipes = text.match(/(?<!\\)\|/g)?.length ?? 0;
	return pipes + 1 - (text.startsWith("|") ? 1 : 0) - (text.length > 1 && /[^\\]\|$/.test(text.slice(-2)) ? 1 : 0);
}

function tableEnd(lines: readonly string[], start: number, mdx: boolean): number {
	let end = start + 1;
	while (end + 1 < lines.length) {
		const next = lines[end + 1] as string;
		if (isBlank(next) || (!mdx && indentOf(next) >= 4) || interrupts(next, ITEM, mdx)) break;
		end++;
	}
	return end;
}

function htmlEnd(lines: readonly string[], start: number, text: string, mdx: boolean): number | undefined {
	if (!text.startsWith("<")) return undefined;
	const until = HTML_UNTIL.find(([open]) => open.test(text))?.[1];
	// `<!-- -->` is not valid MDX, but older MDX files have it. Other tags are JSX there.
	if (until && (!mdx || text.startsWith("<!"))) {
		const close = findFrom(lines, start, (line) => until.test(line));
		return close >= 0 ? close : lastText(lines, lines.length - 1);
	}
	if (mdx || !(HTML_BLOCK.test(text) || HTML_TAG.test(text))) return undefined;
	let end = start;
	while (end + 1 < lines.length && !isBlank(lines[end + 1] as string)) end++;
	return end;
}

/**
 * The end of an import, export or JSX: a blank line outside every bracket. After JSX, a heading or
 * a fence is Markdown again without a blank line. A bracket that does not close is ignored, but a
 * comment that does not close hides the rest, as in HTML.
 */
function bracketsEnd(lines: readonly string[], start: number, jsx: boolean, budget: { left: number }): number {
	const isOpen = bracketTracker(jsx);
	const comment = jsx && JSX_COMMENT.test(dropIndent(lines[start] as string));
	const commentEnd = comment ? findFrom(lines, start, (line) => line.includes("*/")) : start;
	if (commentEnd < 0) return lastText(lines, lines.length - 1);
	let fallback: number | undefined;
	let spent = 0;
	for (let i = start; i < lines.length; i++) {
		const line = lines[i] as string;
		// Up to `fallback` the lines belong to this block. Past it, another block may read them again.
		if (fallback !== undefined) {
			if (line.length >= budget.left) break;
			budget.left -= line.length + 1;
			spent += line.length + 1;
		}
		const open = isOpen(line);
		if (i < commentEnd) continue;
		const text = dropIndent(lines[i + 1] ?? "");
		if (text !== "" && !(jsx && (HEADING.test(text) || openFence(text)))) continue;
		if (!open) {
			budget.left += spent;
			return i;
		}
		fallback ??= i;
	}
	return fallback ?? start;
}

/**
 * After each line, whether a bracket, tag, template or comment is still open. It knows strings, but not
 * regular expressions. In JSX, only what is inside `{}` is code, and only a tag has attribute strings:
 * an apostrophe in text is not a string.
 */
function bracketTracker(jsx: boolean): (line: string) => boolean {
	const CLOSERS: Record<string, string> = { "{": "}", "(": ")", "[": "]" };
	/** What closes each open level, innermost last. */
	const stack: string[] = [];
	return (line) => {
		for (let i = 0; i < line.length; i++) {
			const char = line[i] as string;
			const top = stack.at(-1);
			if (top === "*/") {
				const close = line.indexOf("*/", i);
				if (close < 0) break;
				stack.pop();
				i = close + 1;
			} else if (top === "`") {
				if (char === "\\") i++;
				else if (char === "`") stack.pop();
				else if (char === "$" && line[i + 1] === "{") {
					stack.push("}");
					i++;
				}
			} else if (top === '"' || top === "'") {
				const close = line.indexOf(top, i);
				if (close < 0) break;
				stack.pop();
				i = close;
			} else if (top === ">") {
				if (char === ">") stack.pop();
				else if (char === "{") stack.push("}");
				else if (char === '"' || char === "'") stack.push(char);
			} else if (jsx && !top) {
				if (char === "{") stack.push("}");
				else if (char === "<" && /[A-Za-z_$/>]/.test(line[i + 1] ?? "")) stack.push(">");
			} else if (char === '"' || char === "'") {
				for (i++; i < line.length && line[i] !== char; i++) if (line[i] === "\\") i++;
			} else if (char === "/" && line[i + 1] === "/") {
				break;
			} else if (char === "/" && line[i + 1] === "*") {
				stack.push("*/");
				i++;
			} else if (char === "`") {
				stack.push("`");
			} else if (CLOSERS[char]) {
				stack.push(CLOSERS[char]);
			} else if (char === top) {
				stack.pop();
			}
		}
		return stack.length > 0;
	};
}

function indentedEnd(lines: readonly string[], start: number): number {
	let end = start;
	for (let i = start + 1; i < lines.length; i++) {
		const line = lines[i] as string;
		if (isBlank(line)) continue;
		if (indentOf(line) < 4) break;
		end = i;
	}
	return end;
}

/** Columns of leading space, with tab stops of 4, when the text begins at `column`. */
function indentOf(text: string, column = 0): number {
	let at = column;
	for (const char of text) {
		if (char === " ") at++;
		else if (char === "\t") at += 4 - (at % 4);
		else break;
	}
	return at - column;
}

function findFrom(lines: readonly string[], from: number, matches: (line: string) => boolean): number {
	for (let i = from; i < lines.length; i++) if (matches(lines[i] as string)) return i;
	return -1;
}

/** The last non-blank line at or before `from`. */
function lastText(lines: readonly string[], from: number): number {
	let i = from;
	while (isBlank(lines[i] as string)) i--;
	return i;
}
