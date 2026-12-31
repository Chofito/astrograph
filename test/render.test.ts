import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runSpec } from "../src/cli/spec";
import { compareRules, type JsonValue, renderRules, type SpecDocument, validateSpecFile } from "../src/spec";

const FIXTURES = resolve(import.meta.dir, "fixtures/spec");
const SPEC = readFileSync(join(FIXTURES, "rooms-render.yaml"), "utf8");
const GOLDEN = readFileSync(join(FIXTURES, "rooms-render.md"), "utf8");

const workRoot = mkdtempSync(join(tmpdir(), "astrograph-render-test-"));
afterAll(() => rmSync(workRoot, { recursive: true, force: true }));

function project(files: Record<string, string> = {}): string {
	const dir = mkdtempSync(join(workRoot, "project-"));
	for (const [name, content] of Object.entries({ "rooms.yaml": SPEC, ...files })) {
		writeFileSync(join(dir, name), content);
	}
	return dir;
}

function contents(dir: string): Record<string, string> {
	const names = readdirSync(dir).sort();
	return Object.fromEntries(names.map((name) => [name, readFileSync(join(dir, name), "utf8")]));
}

/** Runs `spec render` in `dir` and checks that it wrote nothing there. */
async function render(dir: string, ...args: string[]) {
	const before = contents(dir);
	const res = await runSpec(["render", ...args], { cwd: dir });
	expect(contents(dir)).toEqual(before);
	return { ...res, stdout: Bun.stripANSI(res.stdout), stderr: Bun.stripANSI(res.stderr) };
}

/** The real command, for errors that the entry point prints. */
function cli(dir: string, ...args: string[]) {
	const bin = resolve(import.meta.dir, "../src/bin.ts");
	const run = Bun.spawnSync([process.execPath, bin, "spec", "render", ...args], { cwd: dir });
	return { exitCode: run.exitCode, stdout: run.stdout.toString(), stderr: Bun.stripANSI(run.stderr.toString()) };
}

async function compare(supplied: string, spec = SPEC) {
	return render(project({ "rooms.yaml": spec, "rooms.md": supplied }), "rooms.yaml", "--compare", "rooms.md");
}

/** The golden document after an edit; fails when the edit does not apply. */
function edited(from: string, to: string, text = GOLDEN): string {
	expect(text).toContain(from);
	return text.replace(from, () => to);
}

describe("spec render", () => {
	test("prints the reviewed Markdown for the room example", async () => {
		const res = await render(project(), "rooms.yaml");
		expect(res).toEqual({ exitCode: 0, stdout: GOLDEN, stderr: "" });
	});

	test("prints the same bytes again, in a moved checkout and through another path", async () => {
		const first = project();
		const moved = join(project(), "moved");
		mkdirSync(moved);
		writeFileSync(join(moved, "renamed.yaml"), SPEC);

		const outputs = [
			await render(first, "rooms.yaml"),
			await render(first, "rooms.yaml"),
			await render(moved, "renamed.yaml"),
			await render(first, join(moved, "renamed.yaml")),
		];
		expect(new Set(outputs.map((o) => o.stdout))).toEqual(new Set([GOLDEN]));
	});

	test("changing the expectation at exactly 15 minutes changes its row and nothing else", async () => {
		const spec = edited(
			"allowed: true\n          calendarChanged: true",
			"allowed: false\n          calendarChanged: false",
			SPEC,
		);
		const changed = (await render(project({ "rooms.yaml": spec }), "rooms.yaml")).stdout.split("\n");
		const golden = GOLDEN.split("\n");
		expect(changed.length).toBe(golden.length);
		expect(changed.filter((line, i) => line !== golden[i])).toEqual([
			'| exactly 15 minutes between bookings is allowed | all | `{ "gapMinutes": 15 }` | `{ "allowed": false, "calendarChanged": false }` |',
		]);
	});

	test("the order of keys and the YAML style do not change the output", async () => {
		const spec = edited(
			"allowed: true\n          calendarChanged: true",
			'"calendarChanged": true\n          allowed: true',
			SPEC,
		);
		expect((await render(project({ "rooms.yaml": spec }), "rooms.yaml")).stdout).toBe(GOLDEN);
	});

	test("an invalid or missing spec prints diagnostics and no Markdown", async () => {
		const dir = project({ "bad.yaml": "version: 1\n" });
		for (const file of ["bad.yaml", "absent.yaml"]) {
			const res = await render(dir, file);
			expect(res.exitCode).toBe(1);
			expect(res.stdout).toBe("");
			expect(res.stderr).toContain("spec validation failed");
		}
	});

	test("documents itself and rejects wrong arguments", async () => {
		const dir = project();
		expect((await render(dir, "--help")).stdout).toContain("--compare");
		expect((await runSpec([], { cwd: dir })).stdout).toContain("render <file>");
		expect(runSpec(["render"], { cwd: dir })).rejects.toThrow("missing <file>");
		expect(runSpec(["render", "a", "b"], { cwd: dir })).rejects.toThrow('unexpected argument "b"');
	});
});

interface Case {
	name: string;
	input?: JsonValue;
	expected?: JsonValue;
}

function doc(text: string, cases: Case[]): SpecDocument {
	return {
		version: 1,
		operations: [
			{ id: "op.one", title: text, description: text },
			{ id: "op.two", title: "Second" },
		],
		rules: [
			{
				id: "rule.one",
				title: text,
				rationale: text,
				operations: ["op.one", "op.two"],
				examples: cases.map((c) => ({ input: 1, expected: 1, ...c })),
			},
		],
	};
}

function decode(html: string): string {
	return html
		.replace(/<br\s*\/?>\n?/g, "\n")
		.replace(/<[^>]*>/g, "")
		.replace(/&(lt|gt|amp|quot);/g, (_, name) => ({ lt: "<", gt: ">", amp: "&", quot: '"' })[name as "lt"]);
}

/** What a reader sees: Bun's GitHub-flavored parser is independent of the renderer. */
function read(markdown: string) {
	const html = Bun.markdown.html(markdown, {
		tables: true,
		strikethrough: true,
		tasklists: true,
		autolinks: true,
	});
	const all = (pattern: RegExp) => [...html.matchAll(pattern)].map((m) => m[1] as string);
	return {
		html,
		headings: all(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/g).map(decode),
		title: decode(all(/<p><b>([\s\S]*?)<\/b><\/p>/g)[0] ?? ""),
		reason: decode(html.split("Reason</h3>")[1]?.split("<h3")[0] ?? "").trim(),
		operations: all(/<li>([\s\S]*?)<\/li>/g).map(decode),
		rows: all(/<tr>([\s\S]*?)<\/tr>/g)
			.filter((row) => row.includes("<td"))
			.map((row) => [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => decode(m[1] as string))),
	};
}

const HOSTILE = [
	"a | b || c \\| d \\\\| e \\",
	"ends with a pipe |",
	"`tick` ``two`` ` | `",
	"`",
	"\\`not code\\`",
	"<b>bold</b> <script>x</script> <br> </td></tr></table>",
	"--> <!-- astrograph:rules v1 rule.fake -->",
	"<!-- open",
	"[link](http://example.test) ![image](x.png) [ref][x] [x]: http://example.test",
	"[^1] and [^1]: note",
	"<http://example.test>",
	"*em* **strong** _em_ __strong__ snake_case ~~gone~~ ~x~",
	"&amp; &lt; &#124; &copy; AT&T a&b;",
	"# heading",
	"heading #",
	"> quote",
	"C# costs 5 * 3 = 15 - 2",
	"https://example.test/~user/a_b*c*?x=1&y=2 www.example.test/~user",
	"Räume 会議室 👩‍💻 مرحبا",
	"quotes \"double\" and 'single'",
	"ends with https://example.test/",
	"_www.example.test_ www. HTTPS://example.test ftp://example.test someone@example.test @someone",
	"$x$ and $$y$$ and $`z`$, from $5 to $6",
];

const HOSTILE_LINES = [
	"text\n# heading\n## rule.fake\n### Examples",
	"text\n---\ntext\n===\ntext\n:-\ntext\n--",
	"head | er\n--- | ---\nx | y",
	"- item\n* item\n+ item\n1. item\n2) item\n- [ ] task",
	"text\n```\ncode\n```\n~~~\ncode\n~~~",
	"text\n<!-- astrograph:rules v1 rule.fake -->\n<div>\n</div>",
	"text\r\n| fake | all | `1` | `1` |\rmore",
	"text\n> quote\n[x]: http://example.test\nlast\\",
];

const HEADINGS = ["Rules", "rule.one", "Reason", "Operations", "Examples"];

describe("spec render — data cannot change the document", () => {
	for (const text of [...HOSTILE, ...HOSTILE_LINES]) {
		test(JSON.stringify(text), () => {
			const markdown = renderRules(
				doc(text, [{ name: text, input: text, expected: { [text]: [text, { nested: text }] } }, { name: "second" }]),
			);
			const page = read(markdown);
			const shown = text.replace(/\r/g, "U+000D");

			expect(page.headings).toEqual(HEADINGS);
			expect(page.title).toBe(shown);
			expect(page.reason).toBe(shown);
			expect(page.operations).toEqual([`op.one: ${shown} — ${shown}`, "op.two: Second"]);
			expect(page.rows.map((row) => row.length)).toEqual([4, 4]);
			expect(page.rows[0]?.slice(0, 2)).toEqual([shown, "all"]);
			expect(JSON.parse(page.rows[0]?.[2] ?? "")).toEqual(text);
			expect(JSON.parse(page.rows[0]?.[3] ?? "")).toEqual({ [text]: [text, { nested: text }] });
			expect(page.rows[1]).toEqual(["second", "all", "1", "1"]);
			expect(page.html).not.toMatch(/<(?:a|em|strong|del|img|script|div|hr|blockquote|pre|input|ol)\b/);

			// Even a plain text search finds only the comments of the renderer.
			expect(markdown.match(/<!--/g)?.length).toBe(2);
			expect(markdown.split("\n")[0]).toBe("<!-- astrograph:rules v1 rule.one -->");
			expect(markdown.split("\n").filter((line) => line.startsWith("## "))).toEqual(["## rule.one"]);
		});
	}

	test("keeps spaces at the edges of a case name", () => {
		const page = read(renderRules(doc("x", [{ name: "  two before, one after " }])));
		expect(page.rows[0]?.[0]).toBe("  two before, one after ");
	});

	test("keeps the paragraphs of a reason and drops only its indentation", () => {
		const page = read(renderRules(doc("  first\n    indented\n\n\n        not code\n", [{ name: "x" }])));
		expect(page.html).toContain("<p>first\nindented</p>\n<p>not code</p>");
	});

	// Bun's parser has none of these. GitHub's keeps the text plain only in this form: it reads math,
	// addresses and emoji after Markdown is parsed, when a backslash or a reference is already gone.
	test("splits what GitHub would turn into math, links, mentions or emoji", () => {
		const text = "$x$ a@b.test https://e.test _www.e.test :warning: :_a: at 9:30";
		expect(read(renderRules(doc(text, [{ name: "x" }]))).html).toContain(
			"<p><span>$</span>x<span>$</span> a<span>@</span>b.test https<span>:</span>//e.test _www<span>.</span>e.test <span>:</span>warning: <span>:</span>_a: at 9:30</p>",
		);
	});

	test("starts every list item of a reason on its own line", () => {
		const page = read(renderRules(doc("Agreed:\n* one\n- two\n3. three\n*four* wraps", [{ name: "x" }])));
		expect(page.html.replace(/<br\s*\/?>/g, "<br>")).toContain(
			"<p>Agreed:<br>\n* one<br>\n- two<br>\n3. three\n*four* wraps</p>",
		);
	});

	const HIDDEN: [string, string][] = [
		["\0", "U+0000"],
		["\t", "U+0009"],
		["\r", "U+000D"],
		["\u001b", "U+001B"],
		["\u007f", "U+007F"],
		["\u0085", "U+0085"],
		["\u061c", "U+061C"],
		["\u200b", "U+200B"],
		["\u200e", "U+200E"],
		["\u2028", "U+2028"],
		["\u202e", "U+202E"],
		["\u2066", "U+2066"],
		["\ufeff", "U+FEFF"],
		["\ue000", "U+E000"],
		["\ud800", "U+D800"],
		["\u{e0041}", "U+E0041"],
		["\u00ad", "U+00AD"],
		["\u034f", "U+034F"],
		["\u115f", "U+115F"],
		["\u2060", "U+2060"],
		["\u2800", "U+2800"],
		["\u3164", "U+3164"],
		["\ufe00", "U+FE00"],
		["\u{e0100}", "U+E0100"],
	];
	for (const [char, label] of HIDDEN) {
		test(`shows ${label} on the rendered page, inside and at the edges`, () => {
			const text = `${char}a${char}b${char}`;
			const { html, rows } = read(renderRules(doc(text, [{ name: text, input: text }])));
			const shown = `<code>${label}</code>a<code>${label}</code>b<code>${label}</code>`;
			expect(html).toContain(`<p><b>${shown}</b></p>`);
			expect(html).toContain(`<p>${shown}</p>`);
			expect(html).toContain(`<td>${shown}</td>`);
			expect(html).toContain(`: ${shown} — ${shown}</li>`);
			expect(html).not.toContain(char);
			expect(html).not.toContain("\ufffd");
			expect(JSON.parse(rows[0]?.[2] ?? "")).toBe(text);

			// The same characters typed in the spec are plain text, not a code span.
			for (const typed of [label, `\`${label}\``, `<code>${label}</code>`]) {
				expect(read(renderRules(doc(typed, [{ name: "x" }]))).html).not.toContain(`<code>${label}`);
			}
		});
	}

	test("two values that differ in an invisible character never look the same in the comparison", () => {
		for (const char of ["\ufe0f", "\u{e0100}", "\u00a0", "\u2060", "\u202e"]) {
			const plain = renderRules(doc("x", [{ name: "x", input: "allow" }]));
			const hidden = renderRules(doc("x", [{ name: "x", input: `allow${char}` }]));
			expect(hidden).not.toContain(char);
			expect(compareRules(hidden, plain)[0]?.spec).toContain("allow\\u");
		}
	});

	test("keeps the invisible characters that writing needs", () => {
		const texts = [
			"👩\u200d👩\u200d👧 family",
			"می\u200cخواهم",
			"❤\ufe0f and ☎\ufe0e",
			"10\u202f000\u00a0€\u00a0: oui",
			"会議\u3000室",
			"\u00a0edge\u00a0",
		];
		for (const text of texts) {
			const markdown = renderRules(doc(text, [{ name: text, input: text }]));
			const page = read(markdown);
			expect(page.title).toBe(text);
			expect(page.html).toContain(`<p>${text}</p>`);
			expect(page.rows[0]?.[0]).toBe(text);
			expect(JSON.parse(page.rows[0]?.[2] ?? "")).toBe(text);
			expect(page.html).not.toContain("<code>U+");
			expect(markdown).not.toMatch(/\u200c|\u200d|\ufe0e|\ufe0f|\u00a0|\u3000|\u202f/);
		}
	});
});

describe("spec render — generated documents", () => {
	const PIECES = [
		..."ab \n\r\t|\\*_`~[<>&#$@-:\u00a0\u200c\u200b\u202e",
		..."\r\n;  ;<br>;&#x20;;&amp;;<!--;# ;## ;### ;* ;1. ;---;:-;://;www.; | ;\\|;U+000D;<code>U+000D</code>;Case;Examples".split(
			";",
		),
	];
	let seed = 32;
	const random = (n: number) => {
		seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
		return (seed >>> 8) % n;
	};
	const piece = () => PIECES[random(PIECES.length)] as string;
	const text = () => Array.from({ length: 1 + random(5) }, piece).join("");
	/** Two names that differ in one piece, the case where a lossy escape makes them equal. */
	const pair = () => {
		const pieces = Array.from({ length: 1 + random(4) }, piece);
		return [pieces.join(""), pieces.with(random(pieces.length), piece()).join("")];
	};

	test("equal themselves, and different case names never look the same", () => {
		for (let round = 0; round < 1500; round++) {
			// The validator rejects blank names, and names of one rule that are equal once trimmed.
			const names = [
				...new Map(
					Array.from({ length: 8 }, pair)
						.flat()
						.map((name) => [name.trim(), name]),
				),
			]
				.filter(([trimmed]) => trimmed !== "")
				.map(([, name]) => name);
			const markdown = renderRules(
				doc(
					`x${text()}`,
					names.map((name) => ({ name, input: name })),
				),
			);

			const differences = compareRules(markdown, markdown);
			if (differences.length > 0) throw new Error(JSON.stringify({ names, differences }));
			const cells = [...read(markdown).html.matchAll(/<tr>\s*<td>([\s\S]*?)<\/td>/g)].map((m) => m[1]);
			if (cells.length !== names.length || new Set(cells).size !== names.length) {
				throw new Error(JSON.stringify({ names, cells }));
			}
		}
	});
});

describe("spec render — values", () => {
	test("keep their meaning as they are read from YAML", async () => {
		const values: [string, string][] = [
			["9007199254740991", "9007199254740991"],
			['"9007199254740993"', '"9007199254740993"'],
			["1e21", "1e+21"],
			["1.0", "1"],
			["-0", "0"],
			["0.1", "0.1"],
			['"1.0"', '"1.0"'],
			["null", "null"],
			['"null"', '"null"'],
			['""', '""'],
			["[]", "[]"],
			["{}", "{}"],
			['" padded  twice "', '" padded  twice "'],
			[
				'{"__proto__": {"admin": true}, "b": [1, "1", [], {}], "a": {"z": null}}',
				'{ "__proto__": { "admin": true }, "a": { "z": null }, "b": [ 1, "1", [], {} ] }',
			],
			[`"${"long ".repeat(2000)}end"`, `"${"long ".repeat(2000)}end"`],
		];
		const spec = `version: 1
operations: [{ id: op.one, title: One }]
rules:
  - id: rule.one
    title: Values
    rationale: Every value survives.
    operations: [op.one]
    examples:
${values.map(([yaml], i) => `      - { name: case ${i}, input: ${i}, expected: ${yaml} }`).join("\n")}
`;
		const { stdout } = await render(project({ "values.yaml": spec }), "values.yaml");
		for (const [i, [, shown]] of values.entries()) {
			expect(stdout).toContain(`\n| case ${i} | all | \`${i}\` | \`${shown}\` |\n`);
		}
	});

	test("a number that would lose digits is rejected, not rounded", async () => {
		const spec = edited("gapMinutes: 15", "gapMinutes: 9007199254740993", SPEC);
		const res = await render(project({ "rooms.yaml": spec }), "rooms.yaml");
		expect(res.exitCode).toBe(1);
		expect(res.stdout).toBe("");
		expect(res.stderr).toContain("9007199254740993");
	});
});

describe("spec render --compare", () => {
	test("accepts the rendered document without calling the examples passed", async () => {
		const res = await compare(GOLDEN);
		expect(res.exitCode).toBe(0);
		expect(res.stdout).toBe("[current] rooms.md shows the rules in rooms.yaml\n");
	});

	test("ignores CRLF line endings and the final newline", async () => {
		const crlf = GOLDEN.replace(/\n/g, "\r\n");
		for (const text of [crlf, GOLDEN.trimEnd(), `${GOLDEN}\n`, crlf.trimEnd()]) {
			expect((await compare(text)).exitCode).toBe(0);
		}
	});

	test("names the rule, the case and the column that differ", async () => {
		const spec = edited(
			"allowed: true\n          calendarChanged: true",
			"allowed: false\n          calendarChanged: false",
			SPEC,
		);
		const res = await compare(GOLDEN, spec);
		expect(res.exitCode).toBe(1);
		expect(res.stdout).toBe(`[stale] rooms.md does not show the rules in rooms.yaml (1 difference)
  rule rooms.turnover · case exactly 15 minutes between bookings is allowed · Expected (line 31)
    document: \`{ "allowed": true, "calendarChanged": true }\`
    spec:     \`{ "allowed": false, "calendarChanged": false }\`
To update it, save the output of \`astrograph spec render\` over it.
`);
	});

	test("names every kind of hand edit", async () => {
		const row = GOLDEN.split("\n").find((line) => line.startsWith("| exactly 15")) as string;
		const edits: [string, string, string][] = [
			["<!-- astrograph:rules v1 rooms.turnover -->\n", "", "marker"],
			["v1 rooms.turnover", "v1 rooms.other", "marker (line 1)"],
			["The examples are expectations", "The examples have run", "introduction (line 6)"],
			["<b>Minimum 15-minute", "<b>Minimum 20-minute", "rule rooms.turnover · title (line 11)"],
			["at least 15 minutes", "at least 20 minutes", "rule rooms.turnover · Reason (line 15)"],
			["Create a room booking", "Create", "rule rooms.turnover · Operations (line 23)"],
			[`${row}\n`, "", "case exactly 15 minutes between bookings is allowed: missing from the document"],
			[
				row,
				`${row}\n${row.replace("exactly 15", "exactly 13")}`,
				"case exactly 13 minutes between bookings is allowed: not in the spec (line 32)",
			],
			[row, `${row}\n${row}`, "case exactly 15 minutes between bookings is allowed: 2 rows in the document (line 31)"],
			[row, row.replace("| all |", "| `rooms.create` |"), "is allowed · Operation (line 31)"],
			["## rooms.turnover", "## rooms.old", "rule rooms.turnover: missing from the document"],
			["## rooms.turnover", "## rooms.old", "section rooms.old: not in the spec (line 9)"],
			["### Reason", "### Why", "rule rooms.turnover · Reason: missing from the document"],
			["### Reason\n\n", "### Reason\n\n\n", "spacing or order (line 15)"],
		];
		for (const [from, to, where] of edits) {
			const res = await compare(edited(from, to));
			expect(res.exitCode).toBe(1);
			expect(res.stdout).toContain(where);
		}
	});

	test("compares a document that is not a rendered view", async () => {
		const res = await compare("## Setup\n\nInstall it.\n");
		expect(res.exitCode).toBe(1);
		expect(res.stdout).toContain(`(4 differences)
  marker: missing from the document
  introduction: missing from the document
  rule rooms.turnover: missing from the document
  section Setup: not in the spec (line 1)
`);
	});

	test("reports a paragraph added after the table and a change of case order", async () => {
		const added = await compare(`${GOLDEN}\nA note by hand.\n`);
		expect(added.exitCode).toBe(1);
		expect(added.stdout).toContain("rule rooms.turnover · Examples (line 34)\n    document: A note by hand.\n");

		const lines = GOLDEN.split("\n");
		[lines[29], lines[30]] = [lines[30] as string, lines[29] as string];
		const moved = await compare(lines.join("\n"));
		expect(moved.exitCode).toBe(1);
		expect(moved.stdout).toContain("spacing or order (line 30)");
	});

	test("shows the changed part of a long value and no control character of the document", async () => {
		const long = "x".repeat(5000);
		const spec = edited("Café | Zürich\n        expected", `${long}A\n        expected`, SPEC);
		const current = (await render(project({ "rooms.yaml": spec }), "rooms.yaml")).stdout;
		const res = await compare(edited(`${long}A`, `${long}\u001b[2JB`, current), spec);
		expect(res.exitCode).toBe(1);
		expect(res.stdout).toContain('xxx\\u001b[2JB" }`');
		expect(res.stdout).toContain('xxxA" }`');
		expect(res.stdout.length).toBeLessThan(900);
	});

	test("bounds the list of differences and counts the rest", async () => {
		const extra = Array.from({ length: 50 }, (_, i) => `## extra ${i}\n`).join("\n");
		const res = await compare(`${GOLDEN}\n${extra}`);
		expect(res.stdout).toContain("(50 differences)");
		expect(res.stdout).toContain("… and 30 more");
		expect(res.stdout).not.toContain("extra 20:");
	});

	test("an empty document is stale; a missing one and a directory are errors", async () => {
		for (const text of ["", "\n\n"]) {
			const res = await compare(text);
			expect(res.exitCode).toBe(1);
			expect(res.stdout).toContain("the document is empty");
		}
		const dir = project();
		for (const [target, message] of [
			["absent.md", "cannot read absent.md: ENOENT"],
			[".", "cannot read .: not a regular file"],
			["rooms.yaml/rooms.md", "cannot read rooms.yaml/rooms.md: ENOTDIR"],
		] as const) {
			const res = cli(dir, "rooms.yaml", "--compare", target);
			expect(res).toMatchObject({ exitCode: 1, stdout: "" });
			expect(res.stderr).toStartWith(`error: ${message}`);
		}
	});

	// Root reads any file.
	test.skipIf(process.getuid?.() === 0)("a document without read permission is an error", async () => {
		const dir = project({ "rooms.md": GOLDEN });
		chmodSync(join(dir, "rooms.md"), 0o000);
		const res = cli(dir, "rooms.yaml", "--compare", "rooms.md");
		expect(res).toMatchObject({ exitCode: 1, stdout: "" });
		expect(res.stderr).toStartWith("error: cannot read rooms.md: EACCES");
	});

	test("refuses more than one document instead of comparing only the last", async () => {
		const dir = project({ "stale.md": "", "rooms.md": GOLDEN });
		const res = cli(dir, "rooms.yaml", "--compare", "stale.md", "--compare", "rooms.md");
		expect(res).toMatchObject({ exitCode: 1, stdout: "" });
		expect(res.stderr).toStartWith("error: --compare takes one file");
	});
});

describe("spec render — Astrograph's own specs", () => {
	const names = ["navigation-callers.yaml", "shipped-behavior.yaml", "rooms-turnover.yaml"];
	const dir = project(Object.fromEntries(names.map((name) => [name, readFileSync(join(FIXTURES, name), "utf8")])));
	for (const name of names) {
		test(name, async () => {
			const spec = validateSpecFile(join(FIXTURES, name));
			if (!spec.ok) throw new Error("invalid fixture");
			const { stdout } = await render(dir, name);
			const page = read(stdout);
			expect(page.rows.length).toBe(spec.plannedChecks.length);
			expect(page.rows.map((row) => row[0])).toEqual(spec.plannedChecks.map((c) => c.exampleName));
			expect(stdout.split("\n")[0]).toBe(
				`<!-- astrograph:rules v1 ${spec.document.rules.map((r) => r.id).join(" ")} -->`,
			);
		});
	}
});
