import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Project } from "../src/core";
import { estimateTokens } from "../src/format";
import {
	type CaseOutcome,
	computeSourceRevision,
	computeSpecRevision,
	evaluateEvidence,
	type ObservationRecord,
	type SpecDocument,
	validateEvidenceFile,
} from "../src/spec";
import { type Args, getTool } from "../src/tools";

const BIN = resolve(import.meta.dir, "../src/bin.ts");
const workRoot = mkdtempSync(join(tmpdir(), "astrograph-rules-test-"));
afterAll(() => rmSync(workRoot, { recursive: true, force: true }));

function write(dir: string, rel: string, content: string | object) {
	const abs = join(dir, rel);
	mkdirSync(dirname(abs), { recursive: true });
	writeFileSync(abs, typeof content === "string" ? content : JSON.stringify(content, null, 1));
}

function git(dir: string, ...args: string[]) {
	const run = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
		cwd: dir,
	});
	if (run.exitCode !== 0) throw new Error(run.stderr.toString());
}

const SOURCE = `export class Rooms {
	create(gap: number) {
		return gap >= 15;
	}
	reschedule(gap: number) {
		return gap >= 15; // SOURCE_MARKER
	}
}
`;

type Observed = Partial<ObservationRecord> & Pick<ObservationRecord, "rule" | "operation">;

/** JSON is valid input for the YAML subset, so fixtures are plain objects. */
function createProject(input: { spec: SpecDocument; bindings: Record<string, string>; observed?: Observed[] }): string {
	const dir = mkdtempSync(join(workRoot, "project-"));
	write(dir, "src/rooms.ts", SOURCE);
	write(dir, "specs/rules.yaml", input.spec);
	write(dir, "specs/bindings.yaml", {
		version: 1,
		bindings: Object.entries(input.bindings).map(([operation, symbol]) => ({ operation, symbol })),
	});
	git(dir, "init", "-q");
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "fixture");
	observe(dir, input.spec, input.observed ?? []);
	return dir;
}

function observe(dir: string, spec: SpecDocument, observed: Observed[]) {
	write(dir, ".astrograph/evidence.json", {
		version: 1,
		specRevision: computeSpecRevision(spec),
		sourceRevision: computeSourceRevision(dir).revision,
		observations: observed.map((o) => ({ case: "short gap", status: "observed", ...o })),
	});
}

const FILES = { spec: "specs/rules.yaml", bindings: "specs/bindings.yaml", evidence: ".astrograph/evidence.json" };

async function ask(dir: string, args: Args): Promise<string> {
	const project = Project.open(dir, { create: true });
	try {
		await project.sync();
		return getTool("rules")?.run(project.graph, args) ?? "";
	} finally {
		project.close();
	}
}

const handleIn = (text: string) => /resume=(ag1~\S+)/.exec(text)?.[1] ?? "";
const entries = (text: string) => [...text.matchAll(/^\d+\. \[(\S+)\] (\S+) · (\S+)/gm)].map((m) => `${m[1]} ${m[2]}`);

const rule = (id: string, operations: string[], extra: Partial<SpecDocument["rules"][number]> = {}) => ({
	id,
	title: `Title of ${id}`,
	rationale: `Reason for ${id}.`,
	operations,
	examples: [{ name: "short gap", input: { rule: id }, expected: { allowed: false } }],
	...extra,
});
const op = (id: string) => ({ id, title: `Operation ${id}` });

const STATES = ["pass", "stale", "mismatch", "missing", "skipped", "setup-failed", "error"];

/** Twelve rules on one method, declared in no useful order, among many that do not concern it. */
function largeFixture(unrelated = 1500) {
	const relevant = Array.from({ length: 12 }, (_, i) => ({ id: `rooms.r${String(11 - i).padStart(2, "0")}`, i }));
	const spec: SpecDocument = {
		version: 1,
		operations: [op("rooms.reschedule"), op("other.run")],
		rules: [
			...Array.from({ length: unrelated }, (_, i) => rule(`other.u${i}`, ["other.run"])),
			...relevant.map(({ id }) => rule(id, ["rooms.reschedule"])),
		],
	};
	const observed = relevant.flatMap(({ id, i }): Observed[] => {
		const state = STATES[i % STATES.length];
		const base = { rule: id, operation: "rooms.reschedule" };
		if (state === "missing") return [];
		if (state === "pass") return [{ ...base, actual: { allowed: false } }];
		if (state === "mismatch") return [{ ...base, actual: { allowed: true } }];
		if (state === "stale") return [{ ...base, actual: { allowed: false }, sourceRevision: "git:older" }];
		return [{ ...base, status: state as ObservationRecord["status"], message: `${state} log` }];
	});
	return { spec, observed, bindings: { "rooms.reschedule": "src/rooms.ts:Rooms.reschedule" } };
}

describe("rules — summary", () => {
	test("a small budget shows contradictions first and the handles reach every relevant rule once", async () => {
		const dir = createProject(largeFixture());
		const target = "src/rooms.ts:Rooms.reschedule";
		const first = await ask(dir, { target, ...FILES, maxTokens: 450 });

		expect(first).toContain(
			"12 rule/operation pair(s), 2 mismatch, 1 error, 1 setup-failed, 2 stale, 2 missing, 2 skipped, 2 pass",
		);
		expect(first).not.toContain("other.");
		expect(first).not.toContain("SOURCE_MARKER");
		expect(entries(first)[0]).toStartWith("mismatch");

		const seen: string[] = [];
		let text = first;
		for (let page = 0; page < 20; page++) {
			expect(estimateTokens(text)).toBeLessThanOrEqual(460);
			const range = /showing (\d+)–(\d+) of 12/.exec(text);
			expect(Number(range?.[1])).toBe(seen.length + 1);
			seen.push(...entries(text));
			expect(Number(range?.[2])).toBe(seen.length);
			const more = /… (\d+) more/.exec(text);
			if (!more) break;
			expect(Number(more[1])).toBe(12 - seen.length);
			text = await ask(dir, { resume: handleIn(text), maxTokens: 450 });
		}
		// Severity first, then rule ID; neither the declaration order nor the page size matters.
		expect(seen).toEqual([
			"mismatch rooms.r02",
			"mismatch rooms.r09",
			"error rooms.r05",
			"setup-failed rooms.r06",
			"stale rooms.r03",
			"stale rooms.r10",
			"missing rooms.r01",
			"missing rooms.r08",
			"skipped rooms.r00",
			"skipped rooms.r07",
			"pass rooms.r04",
			"pass rooms.r11",
		]);
		expect(entries(await ask(dir, { target, ...FILES, maxTokens: 10_000 }))).toEqual(seen);
	});

	test("omitted entries are counted by outcome", async () => {
		const dir = createProject(largeFixture(0));
		const text = await ask(dir, { target: "rooms.reschedule", ...FILES, maxTokens: 160 });
		expect(entries(text)).toEqual(["mismatch rooms.r02"]);
		expect(text).toContain("… 11 more (1 mismatch, 1 error, 1 setup-failed, 2 stale, 2 missing, 2 skipped, 2 pass)");
	});

	test("a static binding never counts as an observation", async () => {
		const dir = createProject(largeFixture(0));
		const text = await ask(dir, { target: "rooms.r04", spec: FILES.spec, bindings: FILES.bindings });
		expect(text).toContain("binding: bound to src/rooms.ts:Rooms.reschedule (method, lines 5-7)");
		expect(text).toContain("[missing] rooms.r04");
		expect(text).toContain("no evidence file given");
	});

	test("an operation the rule covers with no example is reported as uncovered, ahead of a pass", async () => {
		const spec: SpecDocument = {
			version: 1,
			operations: [op("rooms.create"), op("rooms.reschedule")],
			rules: [
				rule("rooms.turnover", ["rooms.create", "rooms.reschedule"], {
					examples: [{ name: "short gap", operation: "rooms.create", input: 14, expected: { allowed: false } }],
				}),
			],
		};
		const observed = [
			{ rule: "rooms.turnover", operation: "rooms.create", actual: { allowed: false } },
			{ rule: "rooms.turnover", operation: "rooms.create", case: "renamed case", actual: 1 },
		];
		const dir = createProject({ spec, bindings: {}, observed });
		const text = await ask(dir, { target: "rooms.turnover", ...FILES });
		expect(entries(text)).toEqual(["uncovered rooms.turnover", "pass rooms.turnover"]);
		expect(text).toContain("unbound (no entry point mapped)");
		expect(text).toContain("1 observation(s) match no approved case");
		expect(text).toContain("1 unmatched, see item=2 view=logs");
		expect(await ask(dir, { resume: handleIn(text), item: 2, view: "logs" })).toContain("case: renamed case");
	});
});

describe("rules — observations in scope", () => {
	test("the edit warning counts exactly the observations that evaluateEvidence turns stale", async () => {
		const fixture = largeFixture(0);
		const dir = createProject(fixture);
		const evaluate = () => {
			const evidence = validateEvidenceFile(join(dir, FILES.evidence));
			if (!evidence.ok) throw new Error("invalid evidence fixture");
			return evaluateEvidence({
				spec: fixture.spec,
				sourceRevision: computeSourceRevision(dir).revision,
				evidence: evidence.document,
			});
		};
		const before = evaluate();
		const text = await ask(dir, { target: "rooms.reschedule", ...FILES });
		appendFileSync(join(dir, "src/rooms.ts"), "// edit\n");
		const after = evaluate();

		const turned = new Map<CaseOutcome, number>();
		before.cases.forEach((c, i) => {
			if (c.outcome === "stale" || after.cases[i]?.outcome !== "stale") return;
			turned.set(c.outcome, (turned.get(c.outcome) ?? 0) + 1);
		});
		expect([...turned.keys()].sort()).toEqual(["error", "mismatch", "pass", "setup-failed", "skipped"]);
		const expected = after.counts.stale - before.counts.stale;
		expect(text).toContain(`Editing source makes ${expected} current observation(s) stale.`);

		// Nothing current is left, so there is nothing to warn about.
		expect(await ask(dir, { target: "rooms.reschedule", ...FILES })).not.toContain("Editing source makes");
	});

	/** Two rules share an operation and one rule spans two; every pair has observations of deleted cases. */
	const scopeFixture = (deleted = 1) => {
		const spec: SpecDocument = {
			version: 1,
			operations: [op("rooms.create"), op("rooms.reschedule")],
			rules: [rule("rooms.turnover", ["rooms.create", "rooms.reschedule"]), rule("rooms.capacity", ["rooms.create"])],
		};
		const pairs = [
			["rooms.turnover", "rooms.create"],
			["rooms.turnover", "rooms.reschedule"],
			["rooms.capacity", "rooms.create"],
		] as const;
		const observed = pairs.flatMap(([ruleId, operation]): Observed[] => [
			{ rule: ruleId, operation, actual: { allowed: false } },
			...Array.from({ length: deleted }, (_, i) => ({
				rule: ruleId,
				operation,
				case: `deleted ${ruleId} ${operation} #${i}`,
				actual: { was: i },
				message: `log of ${ruleId} ${operation} #${i}`,
			})),
		]);
		const bindings = {
			"rooms.create": "src/rooms.ts:Rooms.create",
			"rooms.reschedule": "src/rooms.ts:Rooms.reschedule",
		};
		return { spec, bindings, observed };
	};
	const deletedIn = (text: string) => [...text.matchAll(/case: deleted (\S+ \S+) #\d+/g)].map((m) => m[1]);

	test("unmatched observations belong to the selected rule and operation, not to either one", async () => {
		const dir = createProject(scopeFixture());
		const expected: Record<string, string[]> = {
			"rooms.capacity": ["rooms.capacity rooms.create"],
			"rooms.turnover": ["rooms.turnover rooms.create", "rooms.turnover rooms.reschedule"],
			"rooms.create": ["rooms.capacity rooms.create", "rooms.turnover rooms.create"],
			"Rooms.reschedule": ["rooms.turnover rooms.reschedule"],
		};
		for (const [target, pairs] of Object.entries(expected)) {
			const text = await ask(dir, { target, ...FILES });
			expect(text).toContain(`${pairs.length} observation(s) match no approved case`);
			expect(deletedIn(await ask(dir, { resume: handleIn(text), view: "logs", maxTokens: 5000 }))).toEqual(pairs);
		}
	});

	test("an observation of a pair nobody selected is not announced", async () => {
		const fixture = scopeFixture();
		const own = { rule: "rooms.turnover", operation: "rooms.reschedule" };
		const observed = fixture.observed.filter((o) => o.rule !== own.rule || o.operation !== own.operation);
		const dir = createProject({ ...fixture, observed });
		const text = await ask(dir, { target: "Rooms.reschedule", ...FILES });
		expect(text).toContain("[missing] rooms.turnover");
		expect(text).not.toContain("unmatched");
		expect(text).not.toContain("no approved case");
	});

	test("the summary points at the item whose logs hold its unmatched observations", async () => {
		const dir = createProject(scopeFixture());
		for (const maxTokens of [1500, 170]) {
			let text = await ask(dir, { target: "rooms.create", ...FILES, maxTokens });
			const pointed: string[] = [];
			for (let page = 0; page < 5; page++) {
				expect(estimateTokens(text)).toBeLessThanOrEqual(maxTokens);
				for (const [, item] of text.matchAll(/1 unmatched, see item=(\d+) view=logs/g)) {
					const name = entries(text).length === 1 ? entries(text)[0] : entries(text)[Number(item) - 1];
					const logs = await ask(dir, { resume: handleIn(text), item: Number(item), view: "logs" });
					const [pair, ...others] = deletedIn(logs);
					expect(others).toEqual([]);
					expect(name).toBe(`pass ${pair?.split(" ")[0]}`);
					expect(logs).toContain('observed: {"was":0}');
					pointed.push(String(pair));
				}
				if (!/^… \d+ more/m.test(text)) break;
				text = await ask(dir, { resume: handleIn(text), maxTokens });
			}
			expect(pointed).toEqual(["rooms.capacity rooms.create", "rooms.turnover rooms.create"]);
		}
	});

	test("many unmatched observations of one item page to the end through its handles", async () => {
		const dir = createProject(scopeFixture(25));
		const summary = await ask(dir, { target: "rooms.create", ...FILES });
		expect(summary).toContain("25 unmatched, see item=2 view=logs");
		let text = await ask(dir, { resume: handleIn(summary), item: 2, view: "logs", maxTokens: 250 });
		const seen: string[] = [];
		let pages = 1;
		for (; pages < 100; pages++) {
			expect(estimateTokens(text)).toBeLessThanOrEqual(250);
			seen.push(...[...text.matchAll(/case: (deleted .*)/g)].map((m) => String(m[1])));
			if (!/^… \d+ more/m.test(text)) break;
			text = await ask(dir, { resume: handleIn(text), maxTokens: 250 });
		}
		expect(pages).toBeGreaterThan(3);
		expect(seen).toEqual(Array.from({ length: 25 }, (_, i) => `deleted rooms.turnover rooms.create #${i}`));
	}, 20_000);

	test("an uncovered pair still shows the observations of its deleted cases", async () => {
		const fixture = scopeFixture();
		const [turnover, ...rest] = fixture.spec.rules;
		const spec: SpecDocument = {
			...fixture.spec,
			rules: [
				{
					...(turnover as SpecDocument["rules"][number]),
					examples: [{ name: "x", operation: "rooms.create", input: 1, expected: 1 }],
				},
				...rest,
			],
		};
		const dir = createProject({ ...fixture, spec });
		const text = await ask(dir, { target: "Rooms.reschedule", ...FILES });
		expect(text).toContain("[uncovered] rooms.turnover");
		const logs = await ask(dir, { resume: handleIn(text), item: 1, view: "logs" });
		expect(logs).toContain("case: short gap");
		expect(deletedIn(logs)).toEqual(["rooms.turnover rooms.reschedule"]);
	});
});

describe("rules — targets", () => {
	const spec: SpecDocument = {
		version: 1,
		operations: [op("rooms.create"), op("rooms.reschedule"), op("shared")],
		rules: [rule("rooms.turnover", ["rooms.create", "rooms.reschedule"]), rule("shared", ["shared"])],
	};

	test("a symbol that is one candidate of an ambiguous binding still sees the rule, labeled", async () => {
		const dir = createProject({ spec, bindings: { "rooms.create": "rooms.ts:Rooms.create" } });
		write(dir, "lib/rooms.ts", SOURCE);
		const text = await ask(dir, { target: "src/rooms.ts:Rooms.create", ...FILES });
		expect(entries(text)).toEqual(["missing rooms.turnover"]);
		expect(text).toContain("binding: ambiguous: rooms.ts:Rooms.create");
		expect(text).toContain("the queried symbol is one candidate");
		const code = await ask(dir, { resume: handleIn(text), item: 1, view: "code" });
		expect(code).toContain("candidate: lib/rooms.ts:Rooms.create");
		expect(code).toContain("candidate: src/rooms.ts:Rooms.create");

		const bare = await ask(dir, { target: "Rooms.create", ...FILES });
		expect(bare).toContain('"Rooms.create" is ambiguous');
		expect(bare).not.toContain("resume=");
	});

	test("an ID shared by a rule and an operation asks for a kind", async () => {
		const dir = createProject({ spec, bindings: {} });
		expect(await ask(dir, { target: "shared", ...FILES })).toContain("pass kind=rule|operation");
		expect(await ask(dir, { target: "shared", kind: "operation", ...FILES })).toContain("Rules for operation shared");
	});

	test("an unmapped symbol is not reported as free of rules", async () => {
		const dir = createProject({ spec, bindings: { "rooms.create": "src/gone.ts:Nope" } });
		const text = await ask(dir, { target: "Rooms.reschedule", ...FILES });
		expect(text).toContain("does not mean no rule applies");
		expect(text).toContain("1 other binding(s) do not resolve");
	});

	test("a temporary #id is turned into a path before it reaches the handle", async () => {
		const dir = createProject({ spec, bindings: { "rooms.create": "src/rooms.ts:Rooms.create" } });
		const found = await ask(dir, { target: "Rooms.create", ...FILES });
		const project = Project.open(dir);
		const id = project.graph.lookup("Rooms.create").symbol?.id;
		project.close();
		const text = await ask(dir, { target: `#${id}`, ...FILES });
		expect(text).toBe(found);
		expect(handleIn(text)).toContain("~src/rooms.ts:Rooms.create~");
	});
});

describe("rules — detail views", () => {
	test("a payload larger than the budget can be read in full by following handles", async () => {
		const actual = { text: "🙂é".repeat(3000), allowed: true };
		const spec: SpecDocument = {
			version: 1,
			operations: [op("rooms.reschedule")],
			rules: [rule("rooms.turnover", ["rooms.reschedule"])],
		};
		const message = Array.from({ length: 60 }, (_, i) => `log line ${i}`).join("\n");
		const dir = createProject({
			spec,
			bindings: { "rooms.reschedule": "src/rooms.ts:Rooms.reschedule" },
			observed: [{ rule: "rooms.turnover", operation: "rooms.reschedule", actual, message, source: "harness.ts:9" }],
		});
		const summary = await ask(dir, { target: "rooms.turnover", ...FILES });
		expect(estimateTokens(summary)).toBeLessThan(500);
		expect(summary).toMatch(/observed \{"allowed":true.*… \(\+\d+ chars\)/);
		expect(summary).not.toContain("log line");

		const readAll = async (view: string) => {
			let text = await ask(dir, { resume: handleIn(summary), item: 1, view, maxTokens: 700 });
			const pages = [text];
			while (text.includes("Continue with")) {
				// The handle alone keeps the view and the item.
				text = await ask(dir, { resume: handleIn(text), maxTokens: 700 });
				pages.push(text);
			}
			return pages.map((p) => p.split("\n\n").slice(1, -1).join("\n\n"));
		};
		const cases = await readAll("cases");
		expect(cases.length).toBeGreaterThan(3);
		// Every page repeats which case it belongs to.
		for (const page of cases) expect(page).toContain("1. rooms.turnover · rooms.reschedule");
		const joined = cases.map((p) => p.replace(/^1\. .*\n/gm, "")).join("\n");
		const observed = (joined.split("  observed: ")[1] ?? "").replace(/\n {2}↳ /g, "");
		expect(JSON.parse(observed)).toEqual(actual);

		const logs = (await readAll("logs")).join("\n");
		for (let i = 0; i < 60; i++) expect(logs).toContain(`log line ${i}`);
		expect(logs).toContain("source: harness.ts:9");
		expect((await readAll("code")).join("\n")).toContain("6│ \t\treturn gap >= 15; // SOURCE_MARKER");
	});
});

describe("rules — budget", () => {
	/** Long but realistic: two operations, wide payloads, a rationale and a minified source line. */
	const wide = { text: "x".repeat(900), nested: { list: Array.from({ length: 60 }, (_, i) => i) } };
	const longFixture = () => {
		const spec: SpecDocument = {
			version: 1,
			operations: [op("rooms.create"), op("rooms.reschedule")],
			rules: [
				rule("rooms.minimum-turnover-between-bookings", ["rooms.create", "rooms.reschedule"], {
					title: "Long title ".repeat(30).trim(),
					rationale: "Long reason. ".repeat(80).trim(),
					examples: Array.from({ length: 4 }, (_, i) => ({
						name: `${"long case name ".repeat(12)}${i}`,
						input: { i, ...wide },
						expected: { allowed: false, ...wide },
					})),
				}),
			],
		};
		return { spec, bindings: { "rooms.create": "src/rooms.ts:Rooms.create", "rooms.reschedule": "src/wide.ts:wide" } };
	};
	const create = () => {
		const dir = createProject(longFixture());
		write(dir, "src/wide.ts", `export function wide() { return "${"m".repeat(2000)}"; }\n`);
		return dir;
	};
	const attempt = (dir: string, args: Args) =>
		ask(dir, args).then(
			(text) => ({ text, error: "" }),
			(error: Error) => ({ text: "", error: error.message }),
		);

	test("the reported query fits 200 and keeps the status, the handle and what was cut", async () => {
		const project = resolve(import.meta.dir, "fixtures/spec");
		const dir = mkdtempSync(join(workRoot, "reported-"));
		for (const name of ["navigation-callers.yaml", "navigation-callers.bindings.yaml"]) {
			write(dir, `test/fixtures/spec/${name}`, await Bun.file(join(project, name)).text());
		}
		write(dir, "src/core/graph.ts", "export class Graph {\n\tcallers() {}\n}\n");
		const args = {
			target: "src/core/graph.ts:Graph.callers",
			spec: "test/fixtures/spec/navigation-callers.yaml",
			bindings: "test/fixtures/spec/navigation-callers.bindings.yaml",
		};
		for (const maxTokens of [200, 300]) {
			const text = await ask(dir, { ...args, maxTokens });
			expect(text.length / 4).toBeLessThanOrEqual(maxTokens);
			expect(entries(text)).toEqual(["missing navigation.reexport-alias"]);
			expect(text).toContain("1 missing");
			expect(text).toContain("no evidence file");
			expect(text).toContain("static binding");
			expect(text).toContain("cut");
			expect(text).toMatch(/item=(1|<number>) view=cases/);
			const details = await ask(dir, { resume: handleIn(text), item: 1, view: "cases", maxTokens });
			expect(details.length / 4).toBeLessThanOrEqual(maxTokens);
			expect(details).toContain("When a barrel imports a symbol");
		}
	});

	test("every answer fits its budget or names the smallest one that works", async () => {
		const dir = create();
		const start = handleIn(await ask(dir, { target: "rooms.minimum-turnover-between-bookings", ...FILES }));
		let refused = 0;
		for (const view of ["summary", "cases", "logs", "code"]) {
			for (const maxTokens of [1, 100, 140, 170, 200, 260, 400, 700]) {
				const { text, error } = await attempt(dir, { resume: start, view, maxTokens });
				if (text) {
					expect(estimateTokens(text)).toBeLessThanOrEqual(maxTokens);
					expect(handleIn(text)).not.toBe("");
					continue;
				}
				refused++;
				expect(error).toMatch(/^maxTokens=\d+ is too small/);
				expect(estimateTokens(error)).toBeLessThan(40);
				const minimum = Number(/maxTokens=(\d+)\.?$/.exec(error)?.[1]);
				expect(minimum).toBeGreaterThan(maxTokens);
				expect((await attempt(dir, { resume: start, view, maxTokens: minimum })).text).not.toBe("");
				expect((await attempt(dir, { resume: start, view, maxTokens: minimum - 1 })).error).toContain("too small");
			}
		}
		expect(refused).toBeGreaterThan(0);
	}, 20_000);

	test("paging at a tight budget returns the same rows as one large answer", async () => {
		const dir = create();
		const start = handleIn(await ask(dir, { target: "rooms.minimum-turnover-between-bookings", ...FILES }));
		for (const view of ["cases", "logs", "code"]) {
			// Rows are indented or start with a line number; group lines repeat on every page.
			const rows = (text: string) =>
				(text
					.split("\n\n")
					.slice(1, -1)
					.join("\n\n")
					.match(/^(?: {2}|\d+│).*$/gm) ?? []) as string[];
			const whole = await ask(dir, { resume: start, view, maxTokens: 100_000 });
			expect(whole).toContain("End of list");
			const paged: string[] = [];
			let resume = start;
			for (let page = 0; page < 500; page++) {
				const text = await ask(dir, { resume, maxTokens: 220, ...(page === 0 ? { view } : {}) });
				expect(estimateTokens(text)).toBeLessThanOrEqual(220);
				paged.push(...rows(text));
				if (!/^… \d+ more/m.test(text)) break;
				resume = handleIn(text);
			}
			expect(paged).toEqual(rows(whole));
			expect(paged.length).toBeGreaterThan(5);
		}
	}, 20_000);

	test("candidate lists and unmapped answers respect the budget too", async () => {
		const spec: SpecDocument = {
			version: 1,
			operations: [op("rooms.create")],
			rules: [rule("rooms.turnover", ["rooms.create"])],
		};
		const dir = createProject({ spec, bindings: {} });
		for (let i = 0; i < 6; i++) write(dir, `src/a-rather-long-directory-name/${i}/rooms.ts`, SOURCE);
		const full = await ask(dir, { target: "Rooms.create", ...FILES });
		expect(full).toContain("… at least 2 more");
		const short = await ask(dir, { target: "Rooms.create", ...FILES, maxTokens: 90 });
		expect(estimateTokens(short)).toBeLessThanOrEqual(90);
		expect(short).toContain("is ambiguous");
		expect(short).toMatch(/… at least [3-7] more/);
		for (const target of ["Rooms.create", "src/rooms.ts:Rooms.create"]) {
			await expect(ask(dir, { target, ...FILES, maxTokens: 5 })).rejects.toThrow("too small");
		}
	});
});

describe("rules — handles", () => {
	const start = async (dir: string) =>
		handleIn(await ask(dir, { target: "Rooms.reschedule", ...FILES, maxTokens: 450 }));

	test("each input that changes the answer invalidates the handle and is named", async () => {
		const fixture = largeFixture(3);
		const changes: Record<string, (dir: string) => void> = {
			source: (dir) => appendFileSync(join(dir, "src/rooms.ts"), "// edit\n"),
			spec: (dir) => {
				const [firstRule, ...rest] = fixture.spec.rules;
				write(dir, FILES.spec, { ...fixture.spec, rules: [{ ...firstRule, title: "Changed" }, ...rest] });
			},
			bindings: (dir) =>
				write(dir, FILES.bindings, {
					version: 1,
					bindings: [{ operation: "rooms.reschedule", symbol: "src/rooms.ts:Rooms.create" }],
				}),
			evidence: (dir) => observe(dir, fixture.spec, []),
		};
		for (const [name, change] of Object.entries(changes)) {
			const dir = createProject(fixture);
			const resume = await start(dir);
			change(dir);
			const failure = await ask(dir, { resume }).then(
				(text) => text,
				(error: Error) => error.message,
			);
			expect(failure).toContain("from another revision");
			expect(/changed: ([^)]*)/.exec(failure)?.[1]).toContain(name);
			expect(failure).toContain("target=src/rooms.ts:Rooms.reschedule kind=symbol spec=specs/rules.yaml");
		}
	});

	test("the index config counts as part of the source: it decides what a binding can resolve to", async () => {
		const dir = createProject(largeFixture(0));
		const resume = await start(dir);
		write(dir, ".astrograph/config.json", { exclude: ["src/"] });
		await expect(ask(dir, { resume })).rejects.toThrow("changed: source");
	});

	test("renaming the target method is a revision change, not a missing symbol", async () => {
		const dir = createProject(largeFixture(0));
		const resume = await start(dir);
		write(dir, "src/rooms.ts", SOURCE.replace("reschedule", "move"));
		await expect(ask(dir, { resume })).rejects.toThrow("from another revision");
	});

	test("a handle opens in another checkout of the same revision after a full rebuild", async () => {
		const fixture = largeFixture(0);
		const dir = createProject(fixture);
		const resume = await start(dir);
		expect(decodeURIComponent(resume)).not.toContain(dir);
		const copy = join(workRoot, "clone");
		git(workRoot, "clone", "-q", dir, copy);
		observe(copy, fixture.spec, fixture.observed);
		expect(await ask(copy, { resume })).toBe(await ask(dir, { resume }));
	});

	test("altered, truncated, future and over-specified handles are refused", async () => {
		const dir = createProject(largeFixture(0));
		const resume = await start(dir);
		const altered = resume.replace(/~(\d+)~(\w+\.)/, (_, n, rest) => `~${Number(n) + 1}~${rest}`);
		expect(altered).not.toBe(resume);
		await expect(ask(dir, { resume: altered })).rejects.toThrow("altered or truncated");
		await expect(ask(dir, { resume: resume.slice(0, -3) })).rejects.toThrow("altered or truncated");
		await expect(ask(dir, { resume: resume.replace("ag1", "ag2") })).rejects.toThrow("version ag2");
		await expect(ask(dir, { resume, target: "x" })).rejects.toThrow("pass it without them");
		await expect(ask(dir, { resume, item: 13 })).rejects.toThrow("between 1 and 12");
		await expect(ask(dir, { resume, offset: 12 })).rejects.toThrow("between 0 and 11");
	});

	test("files outside the project are refused, also through a symlink", async () => {
		const dir = createProject(largeFixture(0));
		write(workRoot, "outside.yaml", largeFixture(0).spec);
		symlinkSync(join(workRoot, "outside.yaml"), join(dir, "specs/link.yaml"));
		for (const spec of ["../outside.yaml", join(workRoot, "outside.yaml"), "specs/link.yaml"]) {
			await expect(ask(dir, { target: "rooms.r01", spec })).rejects.toThrow("outside the project");
		}
	});
});

describe("rules — real interfaces", () => {
	const cli = (dir: string, ...args: string[]) => {
		const run = Bun.spawnSync(["bun", BIN, "rules", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
		return { code: run.exitCode, out: run.stdout.toString().trimEnd(), err: run.stderr.toString() };
	};

	/** One MCP server process per session: nothing but the handle passes between two of them. */
	async function session<T>(
		dir: string,
		fn: (call: (args: Args) => Promise<{ text: string; isError: boolean }>) => Promise<T>,
	) {
		const client = new Client({ name: "test", version: "0" });
		await client.connect(new StdioClientTransport({ command: "bun", args: [BIN, "serve", "--mcp"], cwd: dir }));
		try {
			return await fn(async (args) => {
				const result = await client.callTool({ name: "astrograph_rules", arguments: args });
				const [block] = result.content as { text: string }[];
				return { text: block?.text ?? "", isError: result.isError === true };
			});
		} finally {
			await client.close();
		}
	}
	const body = (text: string) => text.split("\n\n— ≈")[0] ?? "";

	test("a fresh stdio session resumes from the handle alone, matches the CLI, then rejects it after an edit", async () => {
		const dir = createProject(largeFixture(200));
		await ask(dir, { target: "rooms.r01", ...FILES }); // builds the index
		const first = await session(dir, (call) => call({ target: "Rooms.reschedule", ...FILES, maxTokens: 450 }));
		expect(first.isError).toBe(false);
		expect(first.text).toMatch(/— ≈\d+ tokens/);
		const resume = handleIn(first.text);

		const second = await session(dir, (call) => call({ resume, maxTokens: 450 }));
		expect(second.isError).toBe(false);
		expect(entries(second.text)).not.toContain(entries(first.text)[0] as string);
		const fromCli = cli(dir, "--resume", resume, "--max-tokens", "450");
		expect(fromCli).toEqual({ code: 0, out: body(second.text), err: "" });

		await session(dir, async (call) => {
			expect((await call({ resume })).isError).toBe(false);
			// Well inside the 2 s in which other tools may skip the sync.
			write(dir, "src/rooms.ts", `// moved\n${SOURCE}`);
			const rejected = await call({ resume });
			expect(rejected.isError).toBe(true);
			expect(rejected.text).toContain("changed: source");
			const again = await call({ target: "Rooms.reschedule", ...FILES });
			expect(again.text).toContain("lines 6-8");
			expect(again.text).toContain("10 stale, 2 missing");
		});
		const rejected = cli(dir, "--resume", resume);
		expect(rejected.code).toBe(1);
		expect(rejected.out).toBe("");
		expect(rejected.err).toContain("changed: source");
	}, 30_000);
});
