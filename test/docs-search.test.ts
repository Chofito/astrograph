import { afterAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Project } from "../src/core";
import { parseCitation, spanDigest } from "../src/docs/citation";
import { toLines } from "../src/docs/document";
import { excerpt } from "../src/docs/excerpt";
import { searchDocuments } from "../src/docs/search";
import { openWorkingTree } from "../src/docs/worktree";
import { estimateTokens, formatDocuments } from "../src/format";
import { type Args, getTool } from "../src/tools";

const BIN = resolve(import.meta.dir, "../src/bin.ts");
const HERE = resolve(import.meta.dir, "..");
const temps: string[] = [];
afterAll(() => {
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "astrograph-docs-")));
	temps.push(dir);
	return dir;
}

function git(root: string, ...args: string[]): void {
	const result = Bun.spawnSync(["git", ...args], { cwd: root });
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

function write(root: string, files: Record<string, string>): void {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	}
}

function repository(files: Record<string, string>): string {
	const root = tempDir();
	git(root, "init", "-q");
	write(root, files);
	git(root, "add", "-A");
	return root;
}

async function initialized(root: string): Promise<Project> {
	const project = Project.open(root, { create: true });
	await project.sync();
	return project;
}

const docs = (root: string, args: Args): string => {
	const tool = getTool("docs");
	if (!tool?.indexless) throw new Error("no docs tool");
	return tool.run({ root }, args);
};

/** `path:lines` of each result, in order. */
const places = (answer: string) => [...answer.matchAll(/^\d+\. (\S+:\d+(?:-\d+)?)/gm)].map((m) => m[1] as string);
const citations = (answer: string) => answer.match(/agcite1:\S+/g) ?? [];
const next = (answer: string) => / after=(\S+)$/m.exec(answer)?.[1];

/** One paragraph per number, all with the word "turnover". */
const paragraphs = (n: number) =>
	Array.from({ length: n }, (_, i) => `Rule ${i + 1} about turnover ${"filler ".repeat(i)}ends.`).join("\n\n");

describe("search", () => {
	test("finds why there is no daemon here in one call under 1,000 tokens", () => {
		const answer = docs(HERE, {
			queries: ["no daemon", "daemon watcher background process", "sync before each query"],
		});
		expect(answer).toContain("No daemon, watcher or lock files; sync before each query.");
		expect(answer).toContain("a sync with no changes is a stat walk");
		expect(estimateTokens(answer)).toBeLessThan(1000);
	});

	test("matches word forms, parts of identifiers, accents, headings and the page title", () => {
		const root = repository({
			"forms.md": "Bookings are rescheduled nightly.\n",
			"names.md": "Set `maxTokenBudget` and `room_turnover`.\n",
			"accents.md": "La decisión fue unánime.\n",
			"heading.md": "# Cancellation policy\n\nAsk the manager.\n",
			"title.mdx": "---\ntitle: Refund handling\n---\n\nSee the desk.\n",
		});
		const first = (query: string) => places(docs(root, { queries: [query] }));
		expect(first("reschedule booking")).toEqual(["forms.md:1"]);
		expect(first("token budget")).toEqual(["names.md:1"]);
		expect(first("maxTokenBudget")).toEqual(["names.md:1"]);
		expect(first("turnover")).toEqual(["names.md:1"]);
		expect(first("decision")).toEqual(["accents.md:1"]);
		// A heading is shown with the text below it, not as a result of its own.
		expect(first("cancellation")).toEqual(["heading.md:3"]);
		expect(first("refund").sort()).toEqual(["title.mdx:1-3", "title.mdx:5"]);
		expect(docs(root, { queries: ["refund desk"] })).toContain("title.mdx:5  Refund handling");
	});

	test("a heading with nothing below it can still be found", () => {
		const root = repository({ "a.md": "# Plan\n\n## Support Windows\n\n## Other\n\ntext\n\n## Support Solaris\n" });
		expect(places(docs(root, { queries: ["windows"] }))).toEqual(["a.md:3"]);
		expect(places(docs(root, { queries: ["solaris"] }))).toEqual(["a.md:9"]);
		expect(places(docs(root, { queries: ["plan"] }))).toHaveLength(3);
	});

	test("a block that several queries find comes before one that a single query finds", () => {
		const root = repository({
			"a.md":
				"Watcher watcher watcher.\n\nDaemon daemon daemon.\n\nThe daemon replaces the watcher in this long text about many other things.\n",
		});
		expect(places(docs(root, { queries: ["watcher", "daemon"] }))[0]).toBe("a.md:5");
	});

	test("the order is fixed, also between equal results", () => {
		const root = repository({
			"b.md": "Same words.\n\nSame words.\n",
			"a.md": "Same words.\n",
			"c/a.md": "Same words.\n",
		});
		const answer = docs(root, { queries: ["same words"] });
		expect(places(answer)).toEqual(["a.md:1", "b.md:1", "b.md:3", "c/a.md:1"]);
		for (let i = 0; i < 3; i++) expect(docs(root, { queries: ["same words"] })).toBe(answer);
		// Each is first for one query, so they are equal once both rankings are joined.
		const tied = repository({ "a.md": "Watcher.\n", "b.md": "Daemon.\n" });
		expect(places(docs(tied, { queries: ["daemon", "watcher"] }))).toEqual(["a.md:1", "b.md:1"]);
	});

	test("`in` keeps one file or folder", () => {
		const root = repository({ "docs/a.md": "Turnover.\n", "docs-old/a.md": "Turnover.\n", "README.md": "Turnover.\n" });
		const within = (path: string) => places(docs(root, { queries: ["turnover"], in: path }));
		expect(within("docs")).toEqual(["docs/a.md:1"]);
		expect(within("./docs/")).toEqual(["docs/a.md:1"]);
		expect(within("README.md")).toEqual(["README.md:1"]);
		expect(within(".")).toHaveLength(3);
		expect(docs(root, { queries: ["turnover"], in: "src" })).toMatch(
			/No tracked Markdown or MDX file.*`src`.*3 elsewhere/,
		);
		for (const outside of ["/", "//", root, "..", "../docs", "docs/../../docs"]) {
			expect(() => within(outside), outside).toThrow("inside the project");
		}
		expect(within("docs/../docs")).toEqual(["docs/a.md:1"]);
	});

	test("long words and long lines do not slow it down", () => {
		const root = repository({
			"a.md": `${"a".repeat(400_000)}ing\n`,
			"b.md": `${"word ".repeat(80_000)}turnover\n`,
			"c.md": `${"b".repeat(200_000)}\n\n${"c d ".repeat(50_000)}\n`,
		});
		const started = performance.now();
		const answer = docs(root, { queries: ["turnover", `${"a".repeat(100_000)}`] });
		expect(places(answer)).toEqual(["b.md:1"]);
		expect(answer).toContain("turnover");
		expect(performance.now() - started).toBeLessThan(2000);
	});
});

describe("excerpts and citations", () => {
	test("a short block is whole; a long one shows its first line and the lines that match, and says it is cut", () => {
		const lines = Array.from({ length: 60 }, (_, i) => `Line ${i + 1} says nothing of interest to anybody here.`);
		lines[0] = "**2026 — A decision with its title first.**";
		lines[40] = "The turnover is fifteen minutes.";
		const root = repository({ "a.md": `${lines.join("\n")}\n\nShort turnover.\n` });
		const answer = docs(root, { queries: ["turnover"], maxTokens: 500 });
		expect(answer).toContain("a.md:62\n");
		expect(answer).toContain("62│ Short turnover.");
		expect(answer).toMatch(/a\.md:1-60 {2}\[cut: \d+ of 60 lines\]/);
		expect(answer).toContain(" 1│ **2026 — A decision with its title first.**");
		expect(answer).toContain("41│ The turnover is fifteen minutes.");
		expect(answer).not.toContain("Line 59 ");

		const cut = citations(answer)
			.map(parseCitation)
			.find((c) => c.end === 60);
		expect(cut).toMatchObject({ id: "a.md", start: 1, end: 60, ...spanDigest(lines, 1, 60) });
		// With room for it, the same call shows the whole block.
		const whole = docs(root, { queries: ["turnover"], limit: 2, maxTokens: 4000 });
		expect(whole).not.toContain("[cut");
		for (const line of lines) expect(whole).toContain(`│ ${line}`);
	});

	test("one very long line shows its start and the part that matches", () => {
		const root = repository({
			"a.md": `Title first. ${"Nothing here at all. ".repeat(200)}The turnover is 15 minutes 🏨. ${"More of it. ".repeat(200)}\n`,
		});
		const answer = docs(root, { queries: ["turnover"], maxTokens: 300 });
		expect(answer).toContain("[cut: part of 1 line]");
		expect(answer).toContain("1│ Title first.");
		expect(answer).toContain("The turnover is 15 minutes 🏨.");
		expect(answer).toContain(" … ");
		expect(estimateTokens(answer)).toBeLessThanOrEqual(300);
	});

	test("long results share the budget", () => {
		const long = `turnover ${"and more text ".repeat(300)}`;
		const root = repository({ "a.md": `${long}\n\n${long}\n\n${long}\n` });
		const answer = docs(root, { queries: ["turnover"] });
		expect(places(answer)).toEqual(["a.md:1", "a.md:3", "a.md:5"]);
		expect(answer.match(/\[cut: part of 1 line\]/g)).toHaveLength(3);
	});

	test("an excerpt is cut only if something is missing, and marks each gap, also the last", () => {
		const text = "x".repeat(95);
		expect(excerpt([text], 1, 1, 98, () => 1)).toEqual({ text: `1│ ${text}` });
		for (let room = 0; room < 98; room++) {
			const { text: shown, cut } = excerpt([text], 1, 1, room, () => 1);
			expect(shown.length).toBeLessThanOrEqual(room);
			expect(cut).toBe(shown ? "part of 1 line" : "0 of 1 line");
			if (shown) expect(shown).toMatch(/^1│ x+ …$/);
		}
		const lines = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of the rule.`);
		lines[11] = "Except on Sundays.";
		for (let room = 30; room < 260; room++) {
			const { text: shown, cut } = excerpt(lines, 1, 12, room, () => 0);
			expect(shown.length).toBeLessThanOrEqual(room);
			expect(cut !== undefined).toBe(!shown.includes("Sundays."));
			expect(/…$/.test(shown)).toBe(cut !== undefined);
		}
	});

	test("a cut does not break an emoji", () => {
		for (let before = 155; before <= 165; before++) {
			const { text, cut } = excerpt([`${"x".repeat(before)}${"🏨".repeat(200)}`], 1, 1, 200, () => 0);
			expect(cut).toBe("part of 1 line");
			expect(text.isWellFormed()).toBe(true);
		}
	});

	test("a citation is of the bytes that were read, and an edit to the block breaks it", () => {
		const root = repository({ "docs/a.md": "# Rooms\n\nThe turnover is 15 minutes.\n\nOther.\n" });
		const matches = () => {
			const { start, end, bytes, digest } = parseCitation(citation);
			return Bun.deepEquals(spanDigest(toLines(readFileSync(join(root, "docs/a.md"), "utf8")), start, end), {
				bytes,
				digest,
			});
		};
		const citation = citations(docs(root, { queries: ["turnover"] }))[0] as string;
		expect(matches()).toBe(true);
		write(root, { "docs/a.md": "# Rooms\n\nThe turnover is 20 minutes.\n\nOther.\n" });
		expect(matches()).toBe(false);
		const again = docs(root, { queries: ["turnover"] });
		expect(again).toContain("20 minutes");
		expect(citations(again)[0]).not.toBe(citation);
	});

	test("a long path, heading or folder never hides a result that fits, nor exceeds the budget", () => {
		const path = `${"a-long-folder-name/".repeat(9)}a.md`;
		const line = "The turnover is fifteen minutes and the text goes on for a while. ".repeat(20);
		const root = repository({ "b.md": `# ${"Long heading ".repeat(60)}\n\n${line}\n`, [path]: `${line}\n` });
		for (let maxTokens = 200; maxTokens < 400; maxTokens += 3) {
			for (const within of ["b.md", path]) {
				const answer = docs(root, { queries: ["turnover"], in: within, maxTokens });
				expect(places(answer), `${maxTokens}`).toEqual([`${within}:${within === path ? 1 : 3}`]);
				expect(answer).toContain("[cut: ");
				expect(estimateTokens(answer)).toBeLessThanOrEqual(maxTokens);
			}
		}
		const deep = docs(root, { queries: ["turnover"], in: "a/".repeat(500), maxTokens: 200 });
		expect(deep).toContain("2 elsewhere");
		expect(estimateTokens(deep)).toBeLessThanOrEqual(200);
	});

	test("a long heading is cut without breaking an emoji or claiming that others are missing", () => {
		for (let before = 110; before < 130; before++) {
			const heading = `${"x".repeat(before)}${"🏨".repeat(30)}`;
			const root = repository({ "a.md": `# ${heading}\n\nTurnover.\n\n## Under\n\nOther.\n` });
			const answer = docs(root, { queries: ["turnover"] });
			expect(answer.isWellFormed()).toBe(true);
			expect(answer).toMatch(/^1\. a\.md:3 {2}x+(?:🏨)*…$/mu);
			expect(docs(root, { queries: ["other"] })).toContain("a.md:7  … > Under\n");
		}
	});

	test("the answer stays within every budget", () => {
		const root = repository({
			"a.md": `# ${"Long heading ".repeat(40)}\n\n${paragraphs(40)}\n`,
			"b.md": `${"turnover text without an end ".repeat(500)}\n`,
			"node_modules/x.md": "# excluded\n",
			"docs/a-rather-long-folder-name/with-a-long-file-name-for-a-decision.md": "- turnover\n- other\n",
		});
		git(root, "add", "-Af");
		for (let maxTokens = 200; maxTokens <= 3000; maxTokens = Math.ceil(maxTokens * 1.13)) {
			const answer = docs(root, { queries: ["turnover", "rule text"], maxTokens });
			expect(estimateTokens(answer), String(maxTokens)).toBeLessThanOrEqual(maxTokens);
			expect(answer).toContain("Not read: 1 (excluded: 1).");
		}
		expect(() => docs(root, { queries: ["turnover"], maxTokens: 199 })).toThrow("at least 200");
	});
});

describe("paging", () => {
	test("pages give every result once, in the order of one long answer", () => {
		const root = repository({ "a.md": `${paragraphs(12)}\n`, "b.md": `${paragraphs(11)}\n` });
		const all = places(docs(root, { queries: ["turnover"], limit: 100, maxTokens: 20_000 }));
		expect(all).toHaveLength(23);
		const seen: string[] = [];
		let after: string | undefined;
		do {
			const answer = docs(root, { queries: ["turnover"], limit: 4, maxTokens: 500, ...(after ? { after } : {}) });
			expect(answer).toContain("23 blocks");
			expect(answer.match(/^\d+\./m)?.[0]).toBe(`${seen.length + 1}.`);
			seen.push(...places(answer));
			after = next(answer);
			if (after) expect(answer).toContain(`… ${23 - seen.length} more`);
		} while (after);
		expect(seen).toEqual(all);
	});

	test("a change to what was shown restarts the list and says so", () => {
		const root = repository({ "a.md": `${paragraphs(8)}\n`, "b.md": "Unrelated text.\n" });
		const args = { queries: ["turnover"], limit: 3 };
		const first = docs(root, args);
		const after = next(first) as string;
		const second = docs(root, { ...args, after });
		expect(second).not.toContain("changed");
		expect(places(second)).toEqual(places(docs(root, { ...args, limit: 6, maxTokens: 5000 })).slice(3));

		// Lines above move everything, but the results before this page are the same.
		write(root, { "a.md": `Intro.\n\n${paragraphs(8)}\n` });
		expect(docs(root, { ...args, after })).toMatch(/^4\. a\.md/m);

		// A new best result would shift the pages: without a word, one would be repeated.
		write(root, { "b.md": "Turnover turnover.\n" });
		const restarted = docs(root, { ...args, after });
		expect(restarted).toMatch(/^The results before this page changed.*starts again/m);
		expect(places(restarted)).toEqual(places(docs(root, args)));

		// An edit to a result that was shown may have changed what the reader took from it.
		write(root, { "b.md": "x\n", "a.md": `${paragraphs(8)}\n`.replace("Rule 1 about", "Rule A about") });
		expect(docs(root, { ...args, after })).toContain("starts again");

		// So would a result that is gone, or other queries.
		write(root, { "b.md": "x\n", "a.md": "Only turnover.\n" });
		expect(docs(root, { ...args, after })).toContain("starts again");
		for (const bad of ["3", "3-xyz", "0-00000000", "offset"]) {
			expect(() => docs(root, { ...args, after: bad })).toThrow("copy `after`");
		}
	});
});

describe("paging after the documents changed", () => {
	const page = (root: string, after?: string) =>
		docs(root, { queries: ["turnover"], limit: 1, ...(after ? { after } : {}) });

	test("says that everything was shown when nothing is left", () => {
		const root = repository({ "a.md": "Turnover one.\n\nTurnover two.\n\nTurnover three.\n" });
		const after = next(docs(root, { queries: ["turnover"], limit: 2 })) as string;
		write(root, { "a.md": "Turnover one.\n\nTurnover two.\n" });
		expect(docs(root, { queries: ["turnover"], limit: 2, after })).toBe(
			"All 2 matching blocks were already shown; there are no more.",
		);
	});

	test("a deleted twin does not hide the other one", () => {
		const under = (...headings: string[]) => headings.map((h) => `# ${h}\n\nSame turnover rule.\n`).join("\n");
		const other = "\n# Policy C\n\nOther turnover text.\n";
		for (const [before, now] of [
			[under("Policy A", "Policy B"), under("Policy B")],
			// Also under the same heading, where only their number tells.
			[under("Policy", "Policy"), under("Policy")],
		] as const) {
			const root = repository({ "a.md": before + other });
			const after = next(page(root));
			write(root, { "a.md": now + other });
			expect(page(root, after)).toMatch(/starts again[\s\S]*Same turnover rule/);
		}
	});

	test("a changed heading above a shown block restarts, lines that only move do not", () => {
		const text = "# Agreed\n\nTurnover rule.\n\n# Agreed\n\nTurnover rule.\n\nTurnover end of day.\n";
		const root = repository({ "a.md": text });
		const after = next(page(root));
		write(root, { "a.md": `Intro.\n\n${text}` });
		expect(page(root, after)).toMatch(/^2\. a\.md:9 /m);
		expect(page(root, after)).not.toContain("starts again");
		write(root, { "a.md": text.replace("Agreed", "Rejected") });
		expect(page(root, after)).toContain("starts again");
	});
});

describe("answers without results", () => {
	test("no match, no document, no searchable word and no Git are different answers", () => {
		const root = repository({ "a.md": "# A\n\nText.\n", "b.md": "More.\n" });
		expect(docs(root, { queries: ["zebra", "quagga"] })).toMatch(/^No block in 2 documents has any of these words\./);
		expect(docs(root, { queries: ["why is there", "¿?"] })).toMatch(/^Nothing to search for/);
		expect(docs(repository({ "a.ts": "export {};\n" }), { queries: ["zebra"] })).toMatch(
			/^No tracked Markdown or MDX file/,
		);
		const plain = tempDir();
		write(plain, { "a.md": "zebra\n" });
		expect(() => docs(plain, { queries: ["zebra"] })).toThrow(/only the files that git tracks/);
		expect(() => docs(root, { queries: ["a", "b", "c", "d", "e", "f"] })).toThrow("at most 5");
		expect(() => docs(root, { queries: ["  "] })).toThrow("at least one");
	});

	test("documents that were not read are counted with the reason", () => {
		const root = repository({
			"a.md": "Zebra.\n",
			"big.md": `zebra ${"x".repeat(600_000)}\n`,
			"vendor/lib.md": "Zebra.\n",
			"bin.md": "zebra\0\n",
			"closed/a.md": "Zebra.\n",
			"gone.md": "Zebra.\n",
			"many.md": `${paragraphs(30)}\n`,
		});
		symlinkSync("a.md", join(root, "link.md"));
		git(root, "add", "link.md");
		rmSync(join(root, "gone.md"));
		chmodSync(join(root, "closed"), 0o000);
		try {
			const note =
				"Not read: 6 (excluded: 1, larger than 512000 bytes: 1, not UTF-8 text: 1, not in the working tree: 1, not readable (EACCES): 1, symbolic link: 1).";
			const found = docs(root, { queries: ["zebra"] });
			expect(places(found)).toEqual(["a.md:1"]);
			expect(found).toContain(note);
			expect(docs(root, { queries: ["quagga"] })).toContain(note);
			// Every note at once, in the smallest answer.
			const least = docs(root, { queries: ["zebra"], after: "7-00000000", maxTokens: 200 });
			expect(least).toContain("starts again");
			expect(least).toContain(note);
			expect(estimateTokens(least)).toBeLessThanOrEqual(200);
			for (let maxTokens = 200; maxTokens < 600; maxTokens += 7) {
				const answer = docs(root, { queries: ["turnover"], limit: 30, maxTokens });
				expect(answer).toContain(note);
				expect(estimateTokens(answer)).toBeLessThanOrEqual(maxTokens);
			}
			expect(docs(root, { queries: ["zebra"], in: "vendor" })).toMatch(
				/^None of the 1 tracked .*\nNot read: 1 \(excluded: 1\)\./,
			);
			expect(docs(root, { queries: ["zebra"], in: "a.md" })).not.toContain("Not read");
		} finally {
			chmodSync(join(root, "closed"), 0o755);
		}
	});

	test("a document that disappears during the query is counted, not an error", () => {
		const root = repository({ "a.md": "Zebra.\n", "b.md": "Zebra.\n" });
		const tree = openWorkingTree(root);
		const vanishing = {
			...tree,
			read(path: string) {
				if (path === "b.md") rmSync(join(root, path));
				return tree.read(path);
			},
		};
		const answer = formatDocuments(searchDocuments(vanishing, ["zebra"]), { limit: 5 }, 1000);
		expect(places(answer)).toEqual(["a.md:1"]);
		expect(answer).toContain("Not read: 1 (not in the working tree: 1).");
	});
});

describe("real interfaces", () => {
	const cli = (cwd: string, ...args: string[]) => cliAt(process.env.HOME ?? "", cwd, ...args);
	const cliAt = (home: string, cwd: string, ...args: string[]) => {
		const run = Bun.spawnSync(["bun", BIN, "docs", ...args], {
			cwd,
			env: { ...process.env, HOME: home, NO_COLOR: "1", FORCE_COLOR: undefined },
		});
		return { code: run.exitCode, out: run.stdout.toString().trimEnd(), err: run.stderr.toString() };
	};

	test("CLI and MCP give the same answer without an index and write nothing", async () => {
		const root = repository({ "docs/a.md": `# Rooms\n\n${paragraphs(9)}\n`, "src/a.ts": "export {};\n" });
		const files = () =>
			(readdirSync(root, { recursive: true }) as string[]).filter((f) => !f.startsWith(".git/")).sort();
		const before = files();
		const client = new Client({ name: "test", version: "0" });
		// From a folder below, with paths still relative to the root of the checkout.
		await client.connect(
			new StdioClientTransport({ command: "bun", args: [BIN, "serve", "--mcp"], cwd: join(root, "src") }),
		);
		const call = async (args: Args) => {
			const result = await client.callTool({ name: "astrograph_docs", arguments: args });
			return { text: (result.content as { text: string }[])[0]?.text ?? "", isError: result.isError === true };
		};
		try {
			const mcp = await call({ queries: ["turnover", "rule ends"], limit: 2 });
			expect(mcp.isError).toBe(false);
			const [body, footer] = mcp.text.split("\n\n— ");
			expect(footer).toMatch(/^≈\d+ tokens$/);
			expect(places(body as string)).toHaveLength(2);
			expect(body).toContain("docs/a.md");
			expect(cli(join(root, "src"), "turnover", "rule ends", "--limit", "2")).toEqual({
				code: 0,
				out: body as string,
				err: "",
			});
			const page2 = await call({ queries: ["turnover", "rule ends"], limit: 2, after: next(body as string) });
			expect(page2.text).toMatch(/^3\. docs/m);

			expect((await call({ queries: [] })).isError).toBe(true);
			const outside = await call({ queries: ["x"], projectPath: tempDir() });
			expect(outside).toEqual({ isError: true, text: expect.stringContaining("only the files that git tracks") });
			expect((await call({ queries: ["x"], projectPath: join(root, "nope") })).text).toContain("does not exist");
		} finally {
			await client.close();
		}
		expect(files()).toEqual(before);
	}, 30_000);

	test("a repository in the home folder is not the project of a folder below it", () => {
		const home = repository({ "a.md": "Zebra.\n", "project/b.md": "Zebra.\n" });
		expect(places(cliAt(home, home, "zebra").out)).toHaveLength(2);
		// Git finds the home repository from below too, but only what is in the folder is searched.
		expect(places(cliAt(home, join(home, "project"), "zebra").out)).toEqual(["b.md:1"]);
	});

	test("CLI errors are one line without a stack trace", () => {
		const plain = tempDir();
		const outside = cli(plain, "turnover");
		expect(outside).toEqual({
			code: 1,
			out: "",
			err: expect.stringMatching(/^error: cannot read documents in [^\n]*\n$/),
		});
		const root = repository({ "a.md": "x\n" });
		expect(cli(root, ..."one two three four five six".split(" ")).err).toMatch(/^error: .*at most 5.*quotes[^\n]*\n$/);
		expect(cli(root, "--help").out).toContain("--in <string>");
	});

	test("reads the checkout it is in, as the rule project.checkout-boundary says for queries", async () => {
		const outer = repository({ "outer.md": "Zebra.\n", "src/deep/a.ts": "export {};\n" });
		git(outer, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "x");
		(await initialized(outer)).close();
		git(outer, "worktree", "add", "-q", "--detach", "worktree");
		write(join(outer, "worktree"), { "outer.md": "Zebra of the worktree.\n" });
		const nested = join(outer, "nested");
		write(nested, { "inner.md": "Zebra.\n", "docs/deep/inner.md": "Zebra.\n" });
		git(nested, "init", "-q");
		git(nested, "add", "-A");

		const search = (cwd: string, ...more: string[]) => cli(join(outer, cwd), "zebra", ...more).out;
		for (const cwd of ["nested", "nested/docs/deep"]) {
			expect(places(search(cwd)), cwd).toEqual(["docs/deep/inner.md:1", "inner.md:1"]);
		}
		for (const cwd of ["worktree", "worktree/src/deep"]) {
			expect(places(search(cwd)), cwd).toEqual(["outer.md:1"]);
			expect(search(cwd), cwd).toContain("Zebra of the worktree.");
		}
		for (const answer of [search("."), search("src/deep"), search("nested", "--path", outer)]) {
			expect(places(answer)).toEqual(["outer.md:1"]);
			expect(answer).not.toContain("of the worktree");
		}
	});
});
