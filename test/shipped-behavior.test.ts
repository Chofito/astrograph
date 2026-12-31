import { afterAll, beforeAll, expect, test } from "bun:test";
import {
	appendFileSync,
	cpSync,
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
import {
	computeSourceRevision,
	computeSpecRevision,
	type EvidenceDocument,
	evaluateEvidence,
	type JsonValue,
	type ObservationRecord,
	validateSpecFile,
} from "../src/spec";

/**
 * Astrograph observed from outside: every example of the specs below runs the CLI in its own
 * process on a synthetic project. Observers receive the input of an example and return what they
 * read from output, exit codes and files. They never see `expected`; `evaluateEvidence` compares.
 *
 * ASTROGRAPH_OBSERVATIONS=<file> saves the observations for `spec check` and `spec review`.
 */
const REPO_ROOT = resolve(import.meta.dir, "..");
const BIN = join(REPO_ROOT, "src/bin.ts");
const SPECS = ["shipped-behavior.yaml", "navigation-callers.yaml"].map((name) => {
	const result = validateSpecFile(join(REPO_ROOT, "test/fixtures/spec", name), name);
	if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
	return result.document;
});

const work = realpathSync(mkdtempSync(join(tmpdir(), "astrograph-shipped-")));
afterAll(() => rmSync(work, { recursive: true, force: true }));
// No user git configuration and no index of the real home directory.
const env = { ...process.env, HOME: join(work, "home"), NO_COLOR: "1" };
mkdirSync(env.HOME);

async function run(cwd: string, ...command: string[]) {
	const child = Bun.spawn(command, { cwd, env, stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { out: out.trimEnd(), err, code };
}
const astrograph = (cwd: string, ...args: string[]) => run(cwd, "bun", BIN, ...args);

/** For steps that must work before there is anything to observe. */
async function ok(result: ReturnType<typeof run>): Promise<string> {
	const { out, err, code } = await result;
	if (code !== 0) throw new Error(`setup exited with ${code}: ${err || out}`);
	return out;
}

function write(dir: string, files: Record<string, string>) {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
}

async function repository(dir: string, files: Record<string, string>) {
	write(dir, files);
	await ok(run(dir, "git", "init", "-q"));
	await commit(dir);
}
async function commit(dir: string) {
	await ok(run(dir, "git", "add", "."));
	await ok(run(dir, "git", "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture"));
}

/** Built once, on first use, and shared by the examples that need it. */
function once<T>(build: () => Promise<T>): () => Promise<T> {
	let value: Promise<T> | undefined;
	return () => {
		value ??= build();
		return value;
	};
}

const LONGEST_LINE = `export function printInvoice() { return "${"x".repeat(3955)}"; }`;

const graphProject = once(async () => {
	const dir = join(work, "graph");
	// Short enough to leave room at 650 tokens, so that the last block is tried and cannot be cut.
	const entries = Array.from({ length: 8 }, (_, i) => `\t\tthis.rows.push(${i}); // ledger row ${i}`).join("\n");
	write(dir, {
		"src/original.ts": "export class Widget {\n\trender() { return 'ok'; }\n}\n",
		"src/barrel.ts": 'import { Widget } from "./original";\nexport { Widget, Widget as AliasedWidget };\n',
		"src/consumer.ts":
			'import { AliasedWidget } from "./barrel";\nexport function renderPage() { return new AliasedWidget(); }\n',
		"src/unrelated.ts": "export class Widget {\n\tlabel() { return 'other'; }\n}\n",
		"src/checkout.ts": `import { pay } from "./payment";

export class Checkout {
	total = 0;
	submit() {
		return pay(this.total);
	}
}

export function placeOrder(total: number) {
	return pay(total + 1);
}
`,
		"src/payment.ts": `import { send } from "./gateway";
import { round } from "./round";

export function pay(amount: number) {
	const rounded = round(amount);
	return send(rounded);
}
`,
		"src/round.ts": "export function round(value: number) {\n\treturn Math.round(value);\n}\n",
		"src/gateway.ts": `import { round } from "./round";


export function send(amount: number) {

	return round(amount * 100);
}
`,
		"src/accounting/documents/invoice-ledger.ts": `export class InvoiceLedger {
	postInvoice(customer: string, issuedAt: Date, dueAt: Date, amount: number, currency: string) {
${entries}
	}
}

${LONGEST_LINE}
`,
	});
	await ok(astrograph(dir, "init"));
	return dir;
});

// Inside `.astrograph/`, so that editing the spec changes its revision and not the source's.
const RULES = ".astrograph/rules.yaml";
const BINDINGS = ".astrograph/bindings.yaml";
const EVIDENCE = ".astrograph/evidence.json";

/** Six approved rules for `accept`, all observed as approved at the first commit. */
const rulesProject = once(async () => {
	const dir = join(work, "rules");
	const ids = [1, 2, 3, 4, 5, 6].map((n) => `limit.r${n}`);
	const rule = (id: string, i: number) => `  - id: ${id}
    title: Limit ${i} ${"applies to every request that reaches the public entry point ".repeat(3)}
    rationale: Agreed with the owner of the entry point.
    operations: [app.accept]
    examples:
      - name: at the limit
        input: { size: ${i} }
        expected: true
`;
	await repository(dir, { "src/app.ts": "export function accept(size: number) {\n\treturn size < 10;\n}\n" });
	await ok(astrograph(dir, "init"));
	write(dir, {
		[RULES]: `version: 1\noperations:\n  - id: app.accept\n    title: Accept\nrules:\n${ids.map(rule).join("")}`,
		[BINDINGS]: "version: 1\nbindings:\n  - operation: app.accept\n    symbol: src/app.ts:accept\n",
	});
	const { out } = await astrograph(dir, "spec", "check", RULES);
	const revision = (of: string) => new RegExp(`${of} revision: +(\\S+)`).exec(out)?.[1];
	write(dir, {
		[EVIDENCE]: JSON.stringify({
			version: 1,
			specRevision: revision("spec"),
			sourceRevision: revision("source"),
			observations: ids.map((id) => ({
				rule: id,
				operation: "app.accept",
				case: "at the limit",
				status: "observed",
				actual: true,
			})),
		}),
	});
	return dir;
});

/** A copy per example, so that edits stay apart. */
async function copyOfRules(): Promise<string> {
	const dir = mkdtempSync(join(work, "copy-"));
	cpSync(await rulesProject(), dir, { recursive: true });
	return dir;
}

async function edit(dir: string, what: string) {
	if (what === "none") return;
	if (what === "spec") {
		const path = join(dir, RULES);
		writeFileSync(path, readFileSync(path, "utf8").replace("expected: true", "expected: false"));
	} else if (what === "source-added") {
		write(dir, { "src/added.ts": "export const added = 1;\n" });
	} else if (what === "source-uncommitted" || what === "source-committed") {
		appendFileSync(join(dir, "src/app.ts"), "// comment\n");
		if (what === "source-committed") await commit(dir);
	} else throw new Error(`unknown edit ${what}`);
}

const nestedCheckouts = once(async () => {
	const outer = join(work, "outer");
	await repository(outer, { "src/outer.ts": "export const outer = 1;\n", "src/deep/.keep": "" });
	await ok(astrograph(outer, "init"));
	await repository(join(outer, "nested"), { "src/nested.ts": "export const nested = 1;\n" });
	await ok(run(outer, "git", "worktree", "add", "-q", "--detach", join(outer, "worktree")));
});

/** The fields an example may set. Each operation reads its own. */
type Input = Record<"target" | "from" | "to" | "edit" | "cwd" | "link", string> & { path?: string; maxTokens: number };

const observers: Record<string, (input: Input) => Promise<unknown>> = {
	"navigation.callers": async ({ target }) => {
		const out = await ok(astrograph(await graphProject(), "callers", target));
		if (out.startsWith("Nothing in the index references")) return { callers: [] };
		const callers: Record<string, string>[] = [];
		let path = "";
		for (const line of out.split("\n").slice(1)) {
			const caller = /^ {2}:\d+ {2}\S+ (\S+) {2}#\d+[^[]*(?:\[(\w+)\])?$/.exec(line);
			if (caller) callers.push({ path, symbol: caller[1] as string, resolution: caller[2] ?? "exact" });
			else if (/^\S+\.ts$/.test(line)) path = line;
			else if (line === "")
				break; // other symbols with the same name
			else throw new Error(`unexpected line: ${line}`);
		}
		return { callers };
	},

	"navigation.context": async ({ maxTokens }) => {
		const dir = await graphProject();
		const context = (budget: number) => ok(astrograph(dir, "context", "invoice", "--max-tokens", String(budget)));
		const headings = (text: string) => [...text.matchAll(/^## \S+ (\S+) /gm)].map((m) => m[1] as string);
		const out = await context(maxTokens);
		const [body = "", notice = ""] = out.split("\nBudget reached");
		const listed = [...notice.matchAll(/^\s+\S+ (\S+) .*(#\d+)$/gm)];
		const counted = Number(/… and (\d+) more/.exec(notice)?.[1] ?? 0);

		const reachable = new Set(headings(body));
		for (const [, name, id] of listed) {
			if ((await ok(astrograph(dir, "node", id as string))).includes(` ${name} `)) reachable.add(name as string);
		}
		if (counted > 0 && notice.includes("raise maxTokens")) {
			for (const name of headings(await context(maxTokens * 10))) reachable.add(name);
		}
		return {
			announced: Number(/ (\d+) symbol\(s\)/.exec(out)?.[1] ?? 0),
			accountedFor: headings(body).length + listed.length + counted,
			reachable: [...reachable].sort(),
			withinBudget: Math.ceil(out.length / 4) <= maxTokens,
			copiesOfLongestLine: out.split(LONGEST_LINE).length - 1,
		};
	},

	"navigation.trace": async ({ from, to }) => {
		const dir = await graphProject();
		const [title = "", ...hops] = (await ok(astrograph(dir, "trace", from, to))).split("\n");
		if (title.startsWith("No reference path")) return { steps: [] };
		const steps = hops.map((line) => {
			const hop = /^ {2}\d+\. \S+ (\S+) {2}\S+ {2}#\d+(?: {2}→ next(?: via (\S+))? at (\S+):(\d+))?$/.exec(line);
			if (!hop) throw new Error(`unexpected line: ${line}`);
			const [, symbol = "", via, path, number] = hop;
			const cited = path && readFileSync(join(dir, path), "utf8").split("\n")[Number(number) - 1];
			return { symbol, ...(via ? { via } : {}), cites: path ? `${path}: ${cited?.trim()}` : null };
		});
		return { static: /\bstatic\b/i.test(title), steps };
	},

	"evidence.check": async ({ edit: what }) => {
		const dir = await copyOfRules();
		await edit(dir, what);
		const { out, code } = await astrograph(dir, "spec", "check", RULES, "--evidence", EVIDENCE);
		const outcomes = [...out.matchAll(/ \[([\w-]+)\] limit\.r\d/g)].map((m) => m[1]);
		if (outcomes.length !== 6) throw new Error(`${outcomes.length} of 6 rules reported: ${out}`);
		return { outcome: [...new Set(outcomes)].sort().join(", "), accepted: code === 0 };
	},

	"rules.query": async ({ maxTokens, edit: what }) => {
		const dir = await copyOfRules();
		const budget = ["--max-tokens", String(maxTokens)];
		const shown = (text: string) => [...text.matchAll(/^\d+\. \[[\w-]+\] (limit\.r\d)/gm)].map((m) => m[1] as string);
		const left = (text: string) => Number(/^… (\d+) more/m.exec(text)?.[1] ?? 0);
		const files = ["--spec", RULES, "--bindings", BINDINGS, "--evidence", EVIDENCE];

		let page = await ok(astrograph(dir, "rules", "src/app.ts:accept", ...files, ...budget));
		const all = shown(page);
		const firstAnswerAccountsFor = all.length + left(page);
		if (left(page) === 0) throw new Error("the first answer left nothing to resume");
		await edit(dir, what);
		while (left(page) > 0) {
			const handle = /resume=(\S+)/.exec(page)?.[1] ?? "";
			const next = await astrograph(dir, "rules", "--resume", handle, ...budget);
			if (next.code !== 0) {
				if (!next.err.includes("from another revision")) throw new Error(next.err);
				return { firstAnswerAccountsFor, refused: true, shownAfterRefusal: shown(next.out + next.err) };
			}
			if (shown(next.out).length === 0) throw new Error(`a page without rules: ${next.out}`);
			page = next.out;
			all.push(...shown(page));
		}
		return {
			firstAnswerAccountsFor,
			refused: false,
			neverShown: [1, 2, 3, 4, 5, 6].map((n) => `limit.r${n}`).filter((id) => !all.includes(id)),
			shownTwice: all.filter((id, i) => all.indexOf(id) !== i),
		};
	},

	"project.find": async ({ cwd, path }) => {
		await nestedCheckouts();
		const { out, err, code } = await astrograph(
			join(work, cwd),
			"files",
			...(path ? ["--path", join(work, path)] : []),
		);
		const answeredFrom = ["outer", "nested"].find((name) => out.includes(`${name}.ts`)) ?? null;
		if (code === 0 && !answeredFrom) throw new Error(`answer from an unknown project: ${out}`);
		return { answeredFrom, asksToInitialize: err.includes("astrograph init") };
	},

	"project.open": async ({ link }) => {
		const dir = mkdtempSync(join(work, "linked-"));
		// An empty file is a valid empty database, so nothing but the refusal prevents a write.
		const target = join(dir, "target");
		const checkout = join(dir, "checkout");
		write(dir, { "target/empty": "", "checkout/src/a.ts": "export const a = 1;\n" });
		mkdirSync(dirname(join(checkout, link)), { recursive: true });
		symlinkSync(link === ".astrograph" ? target : join(target, "empty"), join(checkout, link));
		const contents = () => readdirSync(target).map((name) => [name, readFileSync(join(target, name), "base64")]);

		const before = JSON.stringify(contents());
		const { err, code } = await astrograph(checkout, "init");
		if (code !== 0 && !err.includes("symbolic link")) throw new Error(err);
		return { refused: code !== 0, targetChanged: JSON.stringify(contents()) !== before };
	},
};

async function observeAll(): Promise<EvidenceDocument> {
	const sourceRevision = computeSourceRevision(REPO_ROOT).revision;
	const plan = SPECS.flatMap((spec) =>
		spec.rules.flatMap((rule) =>
			rule.examples.flatMap(({ name, input, operation }) =>
				(operation ? [operation] : rule.operations).map((op) => ({
					key: { rule: rule.id, operation: op, case: name, specRevision: computeSpecRevision(spec) },
					input: input as unknown as Input,
				})),
			),
		),
	);
	const source = "test/shipped-behavior.test.ts";
	const observations: ObservationRecord[] = [];
	const pending = plan.entries();
	// A few at a time: each example starts several processes, and other test files may be running.
	const worker = async () => {
		for (const [i, { key, input }] of pending) {
			try {
				const observe = observers[key.operation];
				if (!observe) throw new Error(`no observer for ${key.operation}`);
				observations[i] = { ...key, status: "observed", actual: (await observe(input)) as JsonValue, source };
			} catch (error) {
				const message = String(error).replaceAll(work, "<tmp>").slice(0, 1000);
				observations[i] = { ...key, status: "error", message, source };
			}
		}
	};
	await Promise.all(Array.from({ length: 4 }, worker));
	if (computeSourceRevision(REPO_ROOT).revision !== sourceRevision) {
		throw new Error("the source changed during the run, so these observations belong to no revision");
	}
	return { version: 1, specRevision: plan[0]?.key.specRevision ?? "", sourceRevision, observations };
}

let evidence: EvidenceDocument;
beforeAll(async () => {
	evidence = await observeAll();
	const file = process.env.ASTROGRAPH_OBSERVATIONS;
	if (file) {
		mkdirSync(dirname(resolve(file)), { recursive: true });
		writeFileSync(file, `${JSON.stringify(evidence, null, 2)}\n`);
	}
}, 60_000);

/** Every case that is not a pass, over both specs. */
const failures = (observations: ObservationRecord[]) =>
	SPECS.flatMap((spec) => {
		const evaluation = evaluateEvidence({
			spec,
			sourceRevision: evidence.sourceRevision,
			evidence: { ...evidence, observations },
		});
		return evaluation.cases
			.filter((c) => c.outcome !== "pass")
			.map(({ caseName, outcome, message, expected, actual }) => ({ caseName, outcome, message, expected, actual }));
	});

test("shipped behavior matches the examples approved in its issues", () => {
	expect(evidence.observations).toHaveLength(23);
	expect(failures(evidence.observations)).toEqual([]);
});

// What the bug behind each issue, or its absence, would have been observed as.
test.each<[string, Record<string, JsonValue>]>([
	["caller via imported-then-re-exported alias resolves to original declaration", { callers: [] }],
	["the final block alone exceeds the budget", { accountedFor: 2 }],
	[
		"one hop cites its call and nothing on the destination",
		{
			steps: [
				{ symbol: "placeOrder", cites: null },
				{ symbol: "pay", cites: null },
			],
		},
	],
	["a comment was added to the source and not committed", { outcome: "pass", accepted: true }],
	["an approved expectation changed", { refused: false }],
	["a linked worktree does not inherit the outer index", { answeredFrom: "outer", asksToInitialize: false }],
	["only the database inside the index directory is a link", { targetChanged: true }],
])("a wrong observation is a mismatch: %s", (name, wrong) => {
	const observations = evidence.observations.map((o) =>
		o.case === name ? { ...o, actual: { ...(o.actual as object), ...wrong } } : o,
	);
	const result = failures(observations).filter((f) => f.caseName === name);
	expect(result).toMatchObject([{ outcome: "mismatch" }]);
});
