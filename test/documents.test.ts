import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { loadConfig, Project } from "../src/core";
import { type Citation, cite, formatCitation, parseCitation, spanDigest } from "../src/docs/citation";
import { type Document, isBlank, toLines } from "../src/docs/document";
import { type Block, splitMarkdown } from "../src/docs/markdown";
import { GIT_REPOSITORY_VARIABLES, openWorkingTree, type Refusal } from "../src/docs/worktree";

const temps: string[] = [];
afterAll(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "astrograph-documents-")));
	temps.push(dir);
	return dir;
}

function git(root: string, ...args: string[]): string {
	const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root });
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	return result.stdout.toString();
}

function write(root: string, files: Record<string, string | Uint8Array>): void {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	}
}

/** A repository with every file tracked. */
function repository(files: Record<string, string | Uint8Array>): string {
	const root = tempDir();
	git(root, "init", "-q");
	write(root, files);
	git(root, "add", "-A");
	return root;
}

function read(root: string, path: string): Document {
	const result = openWorkingTree(root).read(path);
	if ("refused" in result) throw new Error(`${path}: ${result.refused}`);
	return result;
}

/** `kind start-end`, one per block. */
const outline = (text: string, format: "markdown" | "mdx" = "markdown") =>
	splitMarkdown(toLines(text), format).map((b) => `${b.kind} ${b.start}-${b.end}`);

function expectPartition(lines: string[], blocks: Block[]): void {
	const owners = lines.map(() => 0);
	let previous = 0;
	for (const { start, end } of blocks) {
		expect(start).toBeGreaterThan(previous);
		expect(end).toBeGreaterThanOrEqual(start);
		expect(isBlank(lines[start - 1] as string) || isBlank(lines[end - 1] as string)).toBe(false);
		for (let n = start; n <= end; n++) owners[n - 1] = (owners[n - 1] as number) + 1;
		previous = end;
	}
	const wrong = lines.flatMap((line, i) => (owners[i] === 1 || (owners[i] === 0 && isBlank(line)) ? [] : [i + 1]));
	expect(wrong).toEqual([]);
}

describe("splitting", () => {
	test("headings give a trail, and duplicates stay apart by it", () => {
		const text = "# Guide\n\n## Limits\n\nTen.\n\nTwenty.\n\n# API #\n\n## Limits\n\nThirty.\n";
		expect(splitMarkdown(toLines(text), "markdown")).toEqual([
			{ kind: "heading", start: 1, end: 1, trail: ["Guide"] },
			{ kind: "heading", start: 3, end: 3, trail: ["Guide", "Limits"] },
			{ kind: "paragraph", start: 5, end: 5, trail: ["Guide", "Limits"] },
			{ kind: "paragraph", start: 7, end: 7, trail: ["Guide", "Limits"] },
			{ kind: "heading", start: 9, end: 9, trail: ["API"] },
			{ kind: "heading", start: 11, end: 11, trail: ["API", "Limits"] },
			{ kind: "paragraph", start: 13, end: 13, trail: ["API", "Limits"] },
		]);
	});

	test("setext headings, and a rule that only looks like one", () => {
		const blocks = splitMarkdown(toLines("Two\nlines\n===\nText\n---\nmore\n\n---\n#nope"), "markdown");
		expect(blocks.map((b) => [b.kind, b.start, b.end, b.trail.join(" > ")])).toEqual([
			["heading", 1, 3, "Two lines"],
			["heading", 4, 5, "Two lines > Text"],
			["paragraph", 6, 6, "Two lines > Text"],
			["rule", 8, 8, "Two lines > Text"],
			["paragraph", 9, 9, "Two lines > Text"],
		]);
	});

	test("fences: nested, tilde, unclosed, and headings inside them", () => {
		expect(outline("````md\n```js\n# no\n```\n\n````\ntext")).toEqual(["code 1-6", "paragraph 7-7"]);
		expect(outline("~~~\n```\n\n~~~\n# yes")).toEqual(["code 1-4", "heading 5-5"]);
		expect(outline("a\n```\n# no\n\n| a |\n\n")).toEqual(["paragraph 1-1", "code 2-5"]);
		expect(outline("text\n\n    # indented\n\n    code\nnext")).toEqual(["paragraph 1-1", "code 3-5", "paragraph 6-6"]);
	});

	test("a table keeps its rows and takes only its header from the paragraph above", () => {
		expect(outline("intro\n| a | b |\n|---|:-:|\n| 1 | 2 |\nloose row\n\nafter")).toEqual([
			"paragraph 1-1",
			"table 2-5",
			"paragraph 7-7",
		]);
		expect(outline("a | b\n--- | ---\n1 | 2\n# h")).toEqual(["table 1-3", "heading 4-4"]);
		expect(outline("a | b | c\n--- | ---")).toEqual(["paragraph 1-2"]);
		expect(outline("a | b\n    --- | ---")).toEqual(["paragraph 1-2"]);
	});

	test("each top-level list item is a block, with everything nested in it", () => {
		const text = [
			"- one",
			"lazy",
			"- two",
			"",
			"  # not a heading of the page",
			"",
			"  - nested",
			"",
			"  ```",
			"- not an item",
			"",
			"  ```",
			"10. ten",
			"",
			"    ```sh",
			"    # code",
			"",
			"    ```",
			"",
			"after",
		].join("\n");
		// Line 10 leaves the item, because an unindented line ends the item and the fence in it.
		expect(outline(text)).toEqual(["item 1-2", "item 3-9", "item 10-12", "item 13-18", "paragraph 20-20"]);
		expect(outline("text\n2. no\n1. yes\n2. yes\n* * *")).toEqual([
			"paragraph 1-2",
			"item 3-3",
			"item 4-4",
			"rule 5-5",
		]);
	});

	test("block quotes with a fence and a lazy line", () => {
		expect(outline("> a\nlazy\n> # b\nout\n\n> ```\n> # c\n```\nd\n```")).toEqual([
			"quote 1-3",
			"paragraph 4-4",
			"quote 6-7",
			"code 8-10",
		]);
	});

	test("a fence inside nested quotes and items closes, or ends with its container", () => {
		expect(outline("> > ```\n> > # c\n> > ```\n> > text\nlazy")).toEqual(["quote 1-5"]);
		expect(outline("- > ```\n  > # c\n  > ```\n  > text\nlazy")).toEqual(["item 1-5"]);
		expect(outline("> > ```\n> text\nlazy")).toEqual(["quote 1-3"]);
		expect(outline("- ```\n  > ```\n  text\nnot lazy")).toEqual(["item 1-3", "paragraph 4-4"]);
	});

	test("only spaces and tabs indent a line", () => {
		for (const other of ["\f", "\v", "\u00a0", "\u2028", "\u3000"]) {
			expect(outline(`${other}# no\n${other}- no\n${other}`)).toEqual(["paragraph 1-3"]);
			expect(splitMarkdown([`# T${other}`], "markdown")[0]?.trail).toEqual([`T${other}`]);
		}
		expect(outline("~~~ a\u2028b\n# no\n~~~")).toEqual(["code 1-3"]);
	});

	test("front matter only at the top and only when it is closed", () => {
		expect(outline("---\ntitle: x\n\n# note: y\n---\n# T")).toEqual(["frontmatter 1-5", "heading 6-6"]);
		expect(outline("---\ntitle: x\n")).toEqual(["rule 1-1", "paragraph 2-2"]);
		expect(outline("---\n\nProse.\n\n---\n")).toEqual(["rule 1-1", "paragraph 3-3", "rule 5-5"]);
		expect(outline("---\nNote: hello\n\nSome prose.\n\n# Heading\n\n---")).toEqual([
			"rule 1-1",
			"paragraph 2-2",
			"paragraph 4-4",
			"heading 6-6",
			"rule 8-8",
		]);
		expect(outline("---\n- a\n---\n")).toEqual(["rule 1-1", "item 2-2", "rule 3-3"]);
		// Valid YAML with a comment, and front matter for every other tool too.
		expect(outline("---\nNote: hello\n\n# Heading\n\n---")).toEqual(["frontmatter 1-6"]);
		expect(outline("---\na:\n- b\n\n  c: |\n    text\n'd': [\n]\n---")).toEqual(["frontmatter 1-9"]);
		expect(outline("\n---\na: 1\n---")).toEqual(["rule 2-2", "heading 3-4"]);
	});

	test("HTML blocks end where CommonMark ends them", () => {
		expect(outline("<!-- a\n\n# no\n-->\n# yes")).toEqual(["html 1-4", "heading 5-5"]);
		expect(outline("<details>\n# no\n\n# yes\n\n</details>")).toEqual(["html 1-2", "heading 4-4", "html 6-6"]);
		expect(outline("<pre>\n\n# no</pre>\ntext\n<b>bold</b> text")).toEqual(["html 1-3", "paragraph 4-5"]);
	});

	test("MDX: imports, exports and JSX are delimited, never evaluated", () => {
		const marker = join(tempDir(), "evaluated");
		const text = [
			'import { Tabs } from "./tabs";',
			"export const meta = {",
			'  brace: "}",',
			"",
			"  list: [1, 2],",
			"};",
			"",
			`{require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")}`,
			"",
			"<Tabs items={[",
			"",
			"  `# $" + "{'not'} a heading`,",
			"]}>",
			"## Inside",
			"```ts",
			"import x from 'y'",
			"",
			"```",
			"</Tabs>",
			"",
			"import is also a word",
		].join("\n");
		expect(outline(text, "mdx")).toEqual([
			"esm 1-6",
			"jsx 8-8",
			"jsx 10-13",
			"heading 14-14",
			"code 15-18",
			"jsx 19-19",
			"esm 21-21",
		]);
		expect(readdirSync(dirname(marker))).toEqual([]);
		expect(outline("import a from 'a'\n\n{x}")).toEqual(["paragraph 1-1", "paragraph 3-3"]);
		expect(outline('<Comp title="a { b" />\n\n# Yes\n\n}', "mdx")).toEqual(["jsx 1-1", "heading 3-3", "paragraph 5-5"]);
		expect(outline("<Comp\n  a='{\n\n>'\n\n  b\n/>\n\nit's <b>{x}</b>\n\ntext", "mdx")).toEqual([
			"jsx 1-7",
			"paragraph 9-9",
			"paragraph 11-11",
		]);
		// A comment hides what it holds, however long it is.
		const long = `${"x".repeat(50_000)}\n\n`.repeat(30);
		expect(outline(`{/* a\n\n${long}*/}\n\n# Yes`, "mdx")).toEqual(["jsx 1-63", "heading 65-65"]);
		expect(outline("{ /* it's {\n\n# no\n\n*/ x && {\n\n}}\n\ntext", "mdx")).toEqual(["jsx 1-7", "paragraph 9-9"]);
		expect(outline("{/* a\n\n# no\n\n", "mdx")).toEqual(["jsx 1-3"]);
		// A bracket that never closes must not swallow the rest of the page.
		expect(outline("export const a = {\n\n# Title\n\ntext", "mdx")).toEqual([
			"esm 1-1",
			"heading 3-3",
			"paragraph 5-5",
		]);
	});

	test("the search for closing brackets has one budget for the whole document", () => {
		const line = "x".repeat(50_000);
		// Brackets that close cost nothing, however far they are and however many.
		expect(outline(`{\n\n${"x\n".repeat(300)}}\n\n`.repeat(2), "mdx")).toEqual(["jsx 1-303", "jsx 305-607"]);
		expect(splitMarkdown(toLines(`{\n\n${line}\n}\n\n`.repeat(30)), "mdx").map((b) => b.kind)).toEqual(
			Array.from({ length: 30 }, () => "jsx"),
		);
		// Those that do not close use it up. Then a block ends at its first blank line.
		const far = `{\n\n${line}\n}`;
		expect(outline(`{\n\n${far}`, "mdx")).toEqual(["jsx 1-1", "jsx 3-6"]);
		expect(outline(`{\n\n${`${line}\n`.repeat(25)}\n${far}`, "mdx")).toEqual([
			"jsx 1-1",
			"paragraph 3-27",
			"jsx 29-29",
			"paragraph 31-32",
		]);
	});

	test("CRLF, a byte order mark and no final newline change nothing", () => {
		const text = "---\na: 1\n---\n# T\n\npara\npara\n\n- i\n\n```\nx\n```";
		const expected = splitMarkdown(toLines(text), "markdown");
		expect(expected.map((b) => b.kind)).toEqual(["frontmatter", "heading", "paragraph", "item", "code"]);
		for (const variant of [`${text}\n`, `\uFEFF${text}`, text.replaceAll("\n", "\r\n"), text.replaceAll("\n", "\r")]) {
			expect(splitMarkdown(toLines(variant), "markdown")).toEqual(expected);
		}
	});

	test("every non-blank line belongs to exactly one block", () => {
		const pieces = [
			...[
				"",
				"",
				"",
				"  ",
				"\t",
				"text",
				"text | more",
				"# H",
				"## H ##",
				"===",
				"---",
				"- - -",
				"- a",
				"-",
				"  b",
				"   c",
			],
			...[
				"1. a",
				"7) b",
				"    deep",
				"\ttab",
				"> q",
				">",
				"> ```",
				"```",
				"```js",
				"````",
				"~~~",
				"  ```",
				"| a | b |",
			],
			...[
				"|---|---|",
				"<div>",
				"</div>",
				"<!--",
				"-->",
				"<pre>",
				"</pre>",
				"<A b={",
				"}>",
				"{`",
				"`}",
				"<A/>",
				"import a",
			],
			...["export const x = [", "]", "{/* c", "*/}", "\u00a0", "it's {", "// }"],
		];
		// Deterministic, so that a failure can be repeated.
		let seed = 47;
		const next = (n: number) => {
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return Math.floor((seed / 2147483648) * n);
		};
		for (let round = 0; round < 4000; round++) {
			const lines = Array.from({ length: 1 + next(14) }, () => pieces[next(pieces.length)] as string);
			for (const format of ["markdown", "mdx"] as const) expectPartition(lines, splitMarkdown(lines, format));
		}
		const repo = join(import.meta.dir, "..");
		const tree = openWorkingTree(repo);
		expect(tree.paths).toContain("DECISIONS.md");
		for (const path of tree.paths) {
			const document = read(repo, path);
			expectPartition(document.lines, splitMarkdown(document.lines, document.format));
		}
	});

	test("hostile input takes linear time", () => {
		const n = 100_000;
		const inputs = [
			`# a${" ".repeat(n)}b`,
			`# ${"#".repeat(n)}b`,
			"> ".repeat(n),
			"- ".repeat(n),
			"{(\n\n".repeat(n / 4),
		];
		inputs.push(
			"|".repeat(n),
			`a\n${"-|".repeat(n)}`,
			`<a ${"b ".repeat(n)}`,
			`x${" ".repeat(n)}y`,
			"- a\n\n".repeat(n / 5),
			"```\n```\n".repeat(n / 8),
			"<!--\n-->\n".repeat(n / 8),
		);
		// Brackets that never close, before one very long line or very many short ones.
		inputs.push(`${"{\n\n".repeat(20_000)}${"x".repeat(400_000)}`, `${"{\n\n".repeat(250)}${"x\n".repeat(200_000)}`);
		inputs.push('<a b="\n\n'.repeat(n / 10));
		inputs.push("{\n\n".repeat(170_000), `{${"y".repeat(36)}\n\n`.repeat(12_800));
		inputs.push("{/*\n\n".repeat(80_000), "{/* a */\n\n".repeat(50_000));
		for (const input of inputs) {
			const started = performance.now();
			const lines = toLines(input);
			for (const format of ["markdown", "mdx"] as const) splitMarkdown(lines, format);
			spanDigest(lines, 1, 1);
			expect(performance.now() - started, JSON.stringify(input.slice(0, 20))).toBeLessThan(1000);
		}
	});
});

describe("citation", () => {
	const document = (text: string, id = "docs/a.md"): Document => ({
		source: "file",
		id,
		format: "markdown",
		revision: "0123456789ab",
		lines: toLines(text),
	});
	const sample: Citation = {
		source: "file",
		id: "docs/a.md",
		start: 5,
		end: 7,
		heading: "limits",
		trail: "3f1c",
		revision: "0123456789ab",
		bytes: 312,
		digest: "ab".repeat(16),
	};

	test("is one string that reads back to the same data", () => {
		const text = formatCitation(sample);
		expect(text).toMatch(/^agcite1:file:docs\/a\.md:L5-7:limits\.3f1c:0123456789ab:t1\.312\.(ab){16}\.[0-9a-f]{4}$/);
		expect(parseCitation(`  ${text}\n`)).toEqual(sample);
		for (const id of ["a b/ñ:c#d.md", "$(x)/`y`/~z'\".md", "__tests__/_a_b_.md", "100%/%41.md", "日本/@x,{y}.mdx"]) {
			const citation = { ...sample, id, end: 5, heading: "" };
			expect(parseCitation(formatCitation(citation))).toEqual(citation);
		}
	});

	test("needs no quoting in YAML, Markdown or a shell", () => {
		expect(formatCitation({ ...sample, id: "docs/_a_b.md" })).toContain(":docs/%5Fa_b.md:");
		for (const id of [
			"docs/a.md",
			"a b/ñ:c#d.md",
			"$(x)/`y`/~z'\"!*?.md",
			"docs/__tests__/_x_.md",
			"docs/_bar.md",
			"é_a_é/b__c_/_.md",
			"@me/[a](b)<c>&.md",
		]) {
			const text = formatCitation({ ...sample, id, heading: "" });
			expect(text).toMatch(/^[\w./:%-]+$/);
			expect(parseYaml(`why: ${text}\nall: [${text}, {a: ${text}}]`)).toEqual({ why: text, all: [text, { a: text }] });
			const html = (markdown: string) => Bun.markdown.html(markdown).trim();
			expect(html(`See ${text}, and (${text}).`)).toBe(`<p>See ${text}, and (${text}).</p>`);
			expect(html(`Some _${text}_ and __${text}__ here_ too_`)).toBe(
				`<p>Some <em>${text}</em> and <strong>${text}</strong> here_ too_</p>`,
			);
			expect(html(`| a | b |\n|---|---|\n| _x | ${text} |`)).toContain(`<td>${text}</td>`);
			// Some renderers turn `:100:` or `:bug:` into an emoji, so no such name stands alone.
			const [, , , position, heading] = text.split(":");
			for (const field of [position, heading]) expect(field).not.toMatch(/^[a-z0-9_+-]+$/);
			for (const shell of ["sh", "bash", "zsh"].filter((s) => Bun.which(s))) {
				const extended = shell === "zsh" ? "setopt extendedglob; " : "";
				const run = Bun.spawnSync([shell, "-c", `${extended}printf '%s|' ${text} --cite=${text}`]);
				expect(run.stdout.toString()).toBe(`${text}|--cite=${text}|`);
			}
		}
	});

	test("the digest can be checked with standard tools", () => {
		const root = repository({ "a.md": "# T\n\none\n\n    two\n\nend\n" });
		const { digest, bytes } = spanDigest(read(root, "a.md").lines, 3, 5);
		const text = "one\n\n    two\n";
		expect(digest).toBe(createHash("sha256").update(text).digest("hex").slice(0, 32));
		expect(bytes).toBe(text.length);
	});

	test("the digest ignores what editors and checkouts change, and nothing else", () => {
		const base = spanDigest(toLines("caf\u00e9\n\n  x\n"), 1, 3);
		for (const same of ["caf\u00e9\r\n\r\n  x", "cafe\u0301  \n \t\n  x\t", "\uFEFFcaf\u00e9\n\n  x"]) {
			expect(spanDigest(toLines(same), 1, 3)).toEqual(base);
		}
		for (const other of ["cafe\n\n  x", "caf\u00e9\n\nx", "Caf\u00e9\n\n  x", "caf\u00e9\n\n  x\u00a0"]) {
			expect(spanDigest(toLines(other), 1, 3)).not.toEqual(base);
		}
		expect(() => spanDigest(toLines("a\n\nb"), 1, 2)).toThrow("lines 1-2");
		expect(() => spanDigest(toLines("a"), 1, 9)).toThrow("lines 1-9");
	});

	test("the heading is a hint that takes only the room left", () => {
		const heading = "¿Por qué no hay un demonio? A **very** long explanation that does not fit";
		const at = (id: string) => cite(document(`# ${heading}\n\ntext`, id), { start: 3, end: 3, trail: [heading] });
		expect(at("D.md").heading).toBe("por-que-no-hay-un-demonio-a-very-long");
		expect(at("docs/decisions/room-turnover.md").heading).toBe("por-que-no");
		expect(at("docs/decisions/0007-a-long-name-for-a-record.md").heading).toBe("");
		expect(at("日.md").heading).not.toBe("");
		for (const id of ["D.md", "docs/decisions/room-turnover.md"]) {
			expect(formatCitation(at(id)).length).toBeLessThanOrEqual(120);
		}
		expect(cite(document("text"), { start: 1, end: 1, trail: [] }).heading).toBe("");
		expect(cite(document("text"), { start: 1, end: 1, trail: ["決定"] }).heading).toBe("");
	});

	test("the whole heading trail has a short digest, also when the heading does not fit", () => {
		const trail = (...headings: string[]) =>
			cite(document("text", `${"long/".repeat(30)}a.md`), { start: 1, end: 1, trail: headings });
		const base = trail("Café  rooms", "Agreed");
		expect(base.heading).toBe("");
		expect(formatCitation(base)).toContain(`:L1:.${base.trail}:`);
		expect(parseCitation(formatCitation(base))).toEqual(base);
		expect(trail("Cafe\u0301 \trooms", "Agreed").trail).toBe(base.trail);
		// Each heading counts, also an empty one, and only its text does.
		for (const [one, other] of [
			[[], [""]],
			[[""], ["", ""]],
			[["A\nB"], ["A", "B"]],
			[["A", ""], ["A"]],
			[["", "A"], ["A"]],
		] as const) {
			expect(trail(...one).trail).not.toBe(trail(...other).trail);
		}
		for (const same of [" Room   turnover ", "Room\tturnover", "Room\r\n turnover\n"]) {
			expect(trail(same).trail).toBe(trail("Room turnover").trail);
		}
		const others = [
			trail("Café rooms", "Rejected"),
			trail("Bar", "Agreed"),
			trail("Agreed"),
			trail(),
			trail("決定"),
			trail("否決"),
		];
		expect(new Set([base, ...others].map((c) => c.trail)).size).toBe(7);
	});

	test("an unknown version, source or normalization is refused by name", () => {
		const text = formatCitation(sample);
		const refusal = (input: string) => {
			try {
				parseCitation(input);
			} catch (error) {
				return (error as Error).message;
			}
			return "accepted";
		};
		expect(refusal(text.replace("agcite1", "agcite2"))).toContain("version 2");
		expect(refusal("agcite12:anything at all")).toContain("version 12");
		expect(refusal(text.replace(":file:", ":wiki:"))).toContain("`wiki`");
		for (const name of ["p3", "md1", "pdf1", "t1a", "t2", "html-text"]) {
			expect(refusal(text.replace(":t1.", `:${name}.`))).toContain(`normalization \`${name}\``);
		}
		expect(refusal("docs/a.md:5")).toContain("not a citation");
		expect(refusal("ag1~spec.yaml~~~rule~x~summary~~0~a.b.c.d~123456")).toContain("not a citation");
	});

	test("a damaged copy is refused instead of looking stale", () => {
		const text = formatCitation(sample);
		const damaged = [
			...Array.from({ length: text.length - "agcite1:".length }, (_, cut) => text.slice(0, text.length - 1 - cut)),
			`${text}.`,
			`${text})`,
			text.replace("0123456789ab", "0123456789ac"),
			text.replace(".312.", ".313."),
			text.replace("abab", "abba"),
			text.replace(":t1", ":\n  t1"),
			text.replace("5-7", "7-5"),
			text.replace("5-7", "0-7"),
			text.replace("5-7", "3-7"),
			text.replace("L5-7", "L5"),
			text.replace("L5-7", "5-7"),
			text.replace("limits", "limit"),
			text.replace(".3f1c:", ".3f1d:"),
			text.replace(".3f1c:", ":"),
			text.replace("docs/a.md", "docs/%zz.md"),
			text.replace("docs/a.md", "%00.md"),
		];
		for (const input of damaged) expect(() => parseCitation(input)).toThrow(/damaged|not one this/);
	});

	test("the path may be edited by hand, but never to leave the project", () => {
		const text = formatCitation(sample);
		const renamed = text.replace("docs/a.md", "docs/a-much-longer-folder-name/and-a-longer-file-name.md");
		expect(parseCitation(renamed).digest).toBe(sample.digest);
		for (const id of [
			"../a.md",
			"/etc/a.md",
			"docs/../../a.md",
			"docs//a.md",
			"./a.md",
			"%2E%2E/a.md",
			"%2Fetc/a.md",
		]) {
			expect(() => parseCitation(text.replace("docs/a.md", id))).toThrow("outside the project");
		}
	});
});

/**
 * What #49 needs, written only with the data of a citation and the current files. It shows that
 * the format carries enough. It is not the resolver.
 */
function state(root: string, text: string): string {
	const citation = parseCitation(text);
	const tree = openWorkingTree(root);
	const find = (path: string) => {
		const document = tree.read(path);
		if ("refused" in document) return undefined;
		const { lines } = document;
		const matches: { at: string; inContext: boolean }[] = [];
		const blocks = splitMarkdown(lines, document.format);
		/** Whether the text still stands on its own, below the same headings. */
		const inContext = (start: number, end: number) => {
			const first = blocks.find((b) => b.start === start);
			if (!first || !blocks.some((b) => b.end === end)) return false;
			return cite(document, { start, end, trail: first.trail }).trail === citation.trail;
		};
		for (let start = 1; start <= lines.length; start++) {
			for (let end = start; end <= lines.length; end++) {
				if (isBlank(lines[start - 1] as string) || isBlank(lines[end - 1] as string)) continue;
				const span = spanDigest(lines, start, end);
				if (span.bytes !== citation.bytes || span.digest !== citation.digest) continue;
				matches.push({ at: `${path}:${start}-${end}`, inContext: inContext(start, end) });
			}
		}
		return { matches, unchanged: document.revision === citation.revision };
	};
	const cited = find(citation.id);
	const here = `${citation.id}:${citation.start}-${citation.end}`;
	// Same bytes as when it was cited: the line hint is exact, even among duplicates.
	if (cited?.unchanged && cited.matches.some((m) => m.at === here)) return "current";
	const matches = cited?.matches.length ? cited.matches : tree.paths.flatMap((path) => find(path)?.matches ?? []);
	if (matches.length > 1) return "ambiguous";
	const [match] = matches;
	if (match && !match.inContext) return `context changed ${match.at}`;
	if (match) return match.at === here ? "current" : `moved ${match.at}`;
	return cited ? "stale" : "missing";
}

describe("a saved citation", () => {
	const text = "# Rooms\n\n## Turnover\n\nLeave 15 minutes\nbetween bookings.\n\nOther.\n";
	let root: string;
	let saved: string;
	const save = (path: string, content: string) => write(root, { [path]: content });
	beforeAll(() => {
		root = repository({ "docs/rooms.md": text, "docs/other.md": "# Other\n" });
		const document = read(root, "docs/rooms.md");
		const block = splitMarkdown(document.lines, "markdown")[2] as Block;
		saved = formatCitation(cite(document, block));
	});

	test("tells current, moved, stale, ambiguous and missing apart", () => {
		expect(saved).toMatch(/^agcite1:file:docs\/rooms\.md:L5-6:turnover\.[0-9a-f]{4}:/);
		expect(state(root, saved)).toBe("current");

		save("docs/rooms.md", text.replaceAll("\n", "\r\n"));
		expect(state(root, saved)).toBe("current");
		save("docs/rooms.md", text.replace("Other.", "Another."));
		expect(state(root, saved)).toBe("current");
		save("docs/rooms.md", `New.\n\n${text}`);
		expect(state(root, saved)).toBe("moved docs/rooms.md:7-8");
		save("docs/rooms.md", `${text}\n${text}`);
		expect(state(root, saved)).toBe("ambiguous");
		save("docs/rooms.md", text.replace("15", "20"));
		expect(state(root, saved)).toBe("stale");

		save("docs/rooms.md", text);
		git(root, "mv", "docs/rooms.md", "docs/policy.md");
		expect(state(root, saved)).toBe("moved docs/policy.md:5-6");
		rmSync(join(root, "docs/policy.md"));
		expect(state(root, saved)).toBe("missing");
		save("docs/rooms.md", text);
		git(root, "add", "-A");
		expect(state(root, saved)).toBe("current");
	});

	test("the same text in another context is never current", () => {
		const quote = "Leave 15 minutes\nbetween bookings.";
		const changed: Record<string, [string, string]> = {
			"an exception in the same paragraph": [`${quote}\nExcept on Sundays.`, "5-6"],
			"a condition before it": [`Until May:\n${quote}`, "6-7"],
			"commented out": [`<!--\n${quote}\n-->`, "6-7"],
			"commented out with blank lines": [`<!--\n\n${quote}\n\n-->`, "7-8"],
			fenced: [`\`\`\`\n${quote}\n\`\`\``, "6-7"],
		};
		for (const [name, [replacement, at]] of Object.entries(changed)) {
			save("docs/rooms.md", text.replace(quote, replacement));
			expect(state(root, saved), name).toBe(`context changed docs/rooms.md:${at}`);
		}
		for (const [from, to] of [
			["Turnover", "Rejected"],
			["Turnover", "Turnover (rejected)"],
			["Rooms", "Rejected rooms"],
		] as const) {
			save("docs/rooms.md", text.replace(from, to));
			expect(state(root, saved), to).toBe("context changed docs/rooms.md:5-6");
		}
		save("docs/rooms.md", text);
		expect(state(root, saved)).toBe("current");
	});

	test("an empty heading above the text, or a long MDX comment around it, changes the context", () => {
		save("docs/plain.md", "Leave 15 minutes.\n");
		save("docs/plain.mdx", "Leave 15 minutes.\n");
		git(root, "add", "-A");
		const [md, mdx] = ["docs/plain.md", "docs/plain.mdx"].map((path) =>
			formatCitation(cite(read(root, path), { start: 1, end: 1, trail: [] })),
		) as [string, string];
		rmSync(join(root, "docs/plain.mdx"));
		save("docs/plain.md", "#\n\nLeave 15 minutes.\n");
		expect(state(root, md)).toBe("context changed docs/plain.md:3-3");
		rmSync(join(root, "docs/plain.md"));
		const filler = "Old.\n\n".repeat(150);
		save("docs/plain.mdx", `{/*\n\n${filler}Leave 15 minutes.\n\n*/}\n`);
		expect(state(root, mdx)).toBe("context changed docs/plain.mdx:303-303");
	});

	test("a duplicate that was already there is not ambiguous while the file is unchanged", () => {
		save("docs/twice.md", "# A\n\nSame.\n\n# B\n\nSame.\n");
		git(root, "add", "-A");
		const document = read(root, "docs/twice.md");
		const citation = formatCitation(cite(document, { start: 7, end: 7, trail: ["B"] }));
		expect(state(root, citation)).toBe("current");
		save("docs/twice.md", "# A\n\nSame.\n\n# B\n\nSame.\n\nEdited.\n");
		expect(state(root, citation)).toBe("ambiguous");
	});

	test("survives a change of the splitting rules", () => {
		// A whole list and half of a paragraph: spans that today's rules never produce.
		save("docs/list.md", "- one\n- two\n\nfirst line\nsecond line\n");
		git(root, "add", "-A");
		const document = read(root, "docs/list.md");
		expect(outline(document.lines.join("\n"))).toEqual(["item 1-1", "item 2-2", "paragraph 4-5"]);
		const spans = [[1, 2] as const, [5, 5] as const];
		const citations = spans.map(([start, end]) => formatCitation(cite(document, { start, end, trail: [] })));
		for (const citation of citations) expect(state(root, citation)).toBe("current");
		save("docs/list.md", "Intro.\n\n- one\n- two\n\nfirst line\nsecond line\n");
		// The text is found either way. Half a paragraph has no boundary to confirm its context.
		expect(citations.map((c) => state(root, c))).toEqual([
			"moved docs/list.md:3-4",
			"context changed docs/list.md:7-7",
		]);
	});
});

describe("files of the working tree", () => {
	const secret = "zanzibarsecret";
	let root: string;
	let outside: string;
	beforeAll(() => {
		outside = tempDir();
		write(outside, { "a.md": `# ${secret}\n`, "dir/b.md": `# ${secret}\n` });
		root = repository({
			".gitignore": "ignored.md\n",
			"README.md": "# Read me\n",
			"docs/page.mdx": "import x from 'x'\n\n# Page\n",
			"docs/ñandú.md": "# Bird\n",
			"src/a.ts": "export const a = 1;\n",
			"swapped/b.md": "# Inside\n",
			"swapped/not-there.md": "# Inside\n",
			"replaced.md": "# Inside\n",
			"binary.md": new Uint8Array([35, 32, 0, 1, 2]),
			"latin1.md": new Uint8Array([35, 32, 0xf1, 10]),
			"big.md": "x".repeat(600_000),
			"gone.md": "# Gone\n",
			"vendor/lib/README.md": "# Vendored\n",
		});
		write(root, { "ignored.md": `# ${secret}\n`, "untracked.md": `# ${secret}\n` });
		symlinkSync(join(outside, "a.md"), join(root, "link.md"));
		symlinkSync("README.md", join(root, "inner-link.md"));
		git(root, "add", "link.md", "inner-link.md");
		// The index still lists these two as files, but a link now stands in the way.
		renameSync(join(root, "swapped"), join(tempDir(), "swapped"));
		symlinkSync(join(outside, "dir"), join(root, "swapped"));
		rmSync(join(root, "replaced.md"));
		symlinkSync(join(outside, "a.md"), join(root, "replaced.md"));
		rmSync(join(root, "gone.md"));
	});

	test("only tracked regular files inside the project are read, and each refusal has a reason", () => {
		const tree = openWorkingTree(root);
		const results = tree.paths.map((path) => tree.read(path));
		expect(results.flatMap((r) => ("refused" in r ? [] : [r.id])).sort()).toEqual(
			["README.md", "docs/page.mdx", "docs/ñandú.md"].sort(),
		);
		const refused = Object.fromEntries(results.flatMap((r) => ("refused" in r ? [[r.path, r.refused]] : [])));
		expect(refused).toEqual({
			"big.md": "larger than 512000 bytes",
			"binary.md": "not UTF-8 text",
			"gone.md": "not in the working tree",
			"inner-link.md": "symbolic link",
			"latin1.md": "not UTF-8 text",
			"link.md": "symbolic link",
			"replaced.md": "symbolic link",
			"swapped/b.md": "symbolic link",
			"swapped/not-there.md": "symbolic link",
			"vendor/lib/README.md": "excluded",
		});
		expect(JSON.stringify(results)).not.toContain(secret);
	});

	test("a path is read only when git lists it", () => {
		const tree = openWorkingTree(root);
		const up = `../${outside.split("/").at(-1)}/a.md`;
		for (const path of ["ignored.md", "untracked.md", up, join(outside, "a.md"), "docs/../README.md", "src/a.ts", ""]) {
			expect((tree.read(path) as Refusal).refused).toBe("not a Markdown file that git tracks in this project");
		}
	});

	test("the project's own excludes and size limit apply", () => {
		const project = repository({ "a.md": "# A\n", "notes/b.md": "# B\n", "c.md": `# ${"c".repeat(50)}\n` });
		write(project, { ".astrograph/config.json": JSON.stringify({ exclude: ["notes/"], maxFileSize: 20 }) });
		const tree = openWorkingTree(project);
		expect(tree.paths.map((p) => (tree.read(p) as Refusal).refused)).toEqual([
			undefined as unknown as string,
			"larger than 20 bytes",
			"excluded",
		]);
	});

	test("a linked .astrograph is refused without reading its configuration", () => {
		const project = repository({ "a.md": "# A\n" });
		const elsewhere = tempDir();
		write(elsewhere, { "config.json": secret });
		symlinkSync(elsewhere, join(project, ".astrograph"));
		let message = "";
		try {
			openWorkingTree(project);
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toContain("is a symbolic link");
		expect(message).not.toContain(secret);
	});

	test("an invalid linked config.json is refused without repeating its content", () => {
		const project = repository({ "a.md": "# A\n" });
		const elsewhere = tempDir();
		write(elsewhere, { token: secret });
		mkdirSync(join(project, ".astrograph"));
		const config = join(project, ".astrograph/config.json");
		symlinkSync(join(elsewhere, "token"), config);
		expect(() => loadConfig(project)).toThrow(new Error(`invalid ${config}: it is not valid JSON`));
		write(elsewhere, { token: '{"exclude": ["a.md"]}' });
		expect((openWorkingTree(project).read("a.md") as Refusal).refused).toBe("excluded");
		// In a file of the project, the parser's message helps to find the mistake.
		rmSync(config);
		writeFileSync(config, "{ oops }");
		expect(() => loadConfig(project)).toThrow(/oops|Expected/);
	});

	test("a git hook of another repository does not change which files are read", () => {
		const project = repository({ "a.md": "# A\n", ".gitignore": "private.md\n" });
		write(project, { "private.md": `# ${secret}\n` });
		const other = repository({ "private.md": "# Public there\n" });
		const source = JSON.stringify(join(import.meta.dir, "../src/docs/worktree.ts"));
		const script = `const { openWorkingTree } = await import(${source});
			console.log(JSON.stringify(openWorkingTree(${JSON.stringify(project)}).paths));`;
		for (const env of [
			{ GIT_DIR: join(other, ".git") },
			{ GIT_DIR: join(other, ".git"), GIT_WORK_TREE: project },
			{ GIT_INDEX_FILE: join(other, ".git/index") },
		]) {
			const run = Bun.spawnSync(["bun", "-e", script], { env: { ...process.env, ...env } });
			expect(run.stdout.toString().trim()).toBe('["a.md"]');
		}
		// The list in the source has to keep up with git.
		const known = git(project, "rev-parse", "--local-env-vars").trim().split("\n");
		expect(known.filter((name) => !GIT_REPOSITORY_VARIABLES.includes(name))).toEqual([]);
	});

	test("a project below the repository root sees only its own files", () => {
		const repo = repository({ "top.md": "# Top\n", "pkg/in.md": "# In\n" });
		const tree = openWorkingTree(join(repo, "pkg"));
		expect(tree.paths).toEqual(["in.md"]);
		expect((tree.read("../top.md") as Refusal).refused).toContain("not a Markdown file");
	});

	test("outside git nothing is read, and the error says why", () => {
		const plain = tempDir();
		write(plain, { "a.md": "# A\n" });
		expect(() => openWorkingTree(plain)).toThrow(/only the files that git tracks/);
	});

	test("the revision is git's id for the bytes that were read, committed or not", () => {
		const repo = repository({ "a.md": "# A\r\n", "b.md": "# A\r\n" });
		const id = (path: string) => git(repo, "hash-object", "--no-filters", path).slice(0, 12);
		const staged = read(repo, "a.md").revision;
		expect(staged).toBe(id("a.md"));
		expect(read(repo, "b.md").revision).toBe(staged);
		git(repo, "commit", "-qm", "x");
		expect(read(repo, "a.md").revision).toBe(staged);
		write(repo, { "a.md": "# Edited\n" });
		expect(read(repo, "a.md").revision).toBe(id("a.md"));
		expect(read(repo, "a.md").revision).not.toBe(staged);

		const sha256 = tempDir();
		git(sha256, "init", "-q", "--object-format=sha256");
		write(sha256, { "a.md": "# A\n" });
		git(sha256, "add", "a.md");
		expect(read(sha256, "a.md").revision).toBe(git(sha256, "ls-files", "-s").split(" ")[1]?.slice(0, 12) as string);
	});

	test("edits, additions and deletions show in the next read", () => {
		const repo = repository({ "a.md": "# A\n", "b.md": "# B\n" });
		expect(read(repo, "a.md").lines[0]).toBe("# A");
		write(repo, { "a.md": "# Changed\n", "c.md": "# C\n" });
		expect(read(repo, "a.md").lines[0]).toBe("# Changed");
		expect(openWorkingTree(repo).paths).toEqual(["a.md", "b.md"]);
		git(repo, "add", "c.md");
		git(repo, "rm", "-qf", "b.md");
		expect(openWorkingTree(repo).paths).toEqual(["a.md", "c.md"]);
	});

	test("a file with a merge conflict is listed once", () => {
		const repo = repository({ "a.md": "# A\n" });
		git(repo, "commit", "-qm", "base");
		git(repo, "checkout", "-qb", "other");
		write(repo, { "a.md": "# Other\n" });
		git(repo, "commit", "-qam", "other");
		git(repo, "checkout", "-q", "-");
		write(repo, { "a.md": "# Mine\n" });
		git(repo, "commit", "-qam", "mine");
		expect(() => git(repo, "merge", "-q", "other")).toThrow();
		expect(openWorkingTree(repo).paths).toEqual(["a.md"]);
	});

	test("nothing about a document is written to disk", async () => {
		const repo = repository({
			"docs/plan.md": `# Heading ${secret}\n\nText ${secret}.\n`,
			"src/a.ts": "export const a = 1;\n",
		});
		const project = Project.open(repo, { create: true });
		await project.sync();
		project.close();
		const snapshot = (dir: string) =>
			readdirSync(dir, { recursive: true, withFileTypes: true })
				.filter((entry) => entry.isFile() && !entry.parentPath.includes(join(repo, ".git")))
				.map((entry) => join(entry.parentPath, entry.name))
				.sort()
				.map((path) => [path, createHash("sha256").update(readFileSync(path)).digest("hex")]);
		const before = snapshot(repo);
		expect(before.map(([path]) => path)).toContain(join(repo, ".astrograph/graph.db"));

		const tree = openWorkingTree(repo);
		for (const path of tree.paths) {
			const document = read(repo, path);
			for (const block of splitMarkdown(document.lines, document.format)) formatCitation(cite(document, block));
		}
		expect(snapshot(repo)).toEqual(before);

		// Nor does indexing code, which runs beside it.
		const again = Project.open(repo);
		await again.sync();
		again.close();
		for (const name of readdirSync(join(repo, ".astrograph"))) {
			const content = readFileSync(join(repo, ".astrograph", name), "latin1");
			expect(content).not.toContain(secret);
			expect(content).not.toContain("plan.md");
		}
	});
});
