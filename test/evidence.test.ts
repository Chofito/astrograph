import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runSpec } from "../src/cli/spec";
import { Project } from "../src/core";
import {
	computeSourceRevision,
	computeSpecRevision,
	EVIDENCE_SCHEMA,
	type EvidenceDocument,
	evaluateEvidence,
	MAX_OBSERVATION_BYTES,
	type ObservationRecord,
	validateEvidenceSource,
	validateSpecFile,
	validateSpecSource,
} from "../src/spec";
import { getTool } from "../src/tools";

const REPO_ROOT = resolve(import.meta.dir, "..");
const PILOT_SPEC_PATH = join(REPO_ROOT, "test/fixtures/spec/navigation-callers.yaml");
const TURNOVER_SPEC_PATH = join(REPO_ROOT, "test/fixtures/spec/rooms-turnover.yaml");

const workRoot = mkdtempSync(join(tmpdir(), "astrograph-evidence-test-"));
afterAll(() => rmSync(workRoot, { recursive: true, force: true }));

function writeFiles(dir: string, files: Record<string, string>) {
	for (const [rel, content] of Object.entries(files)) {
		const abs = join(dir, rel);
		mkdirSync(dirname(abs), { recursive: true });
		writeFileSync(abs, content, "utf8");
	}
}

function runGit(dir: string, args: string[]) {
	const res = Bun.spawnSync(["git", ...args], {
		cwd: dir,
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	});
	if (res.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString("utf8")}`);
	}
	return res.stdout.toString("utf8").trim();
}

function createReexportGitFixture(prefix: string): string {
	const dir = mkdtempSync(join(workRoot, `${prefix}-`));
	writeFiles(dir, {
		"src/original.ts": "export class Widget {\n\trender() { return 'ok'; }\n}\n",
		"src/barrel.ts": 'import { Widget } from "./original";\nexport { Widget, Widget as AliasedWidget };\n',
		"src/consumer.ts":
			'import { AliasedWidget } from "./barrel";\nexport function renderPage() { return new AliasedWidget(); }\n',
		"src/unrelated.ts": "export class Widget {\n\tlabel() { return 'other'; }\n}\n",
	});
	runGit(dir, ["init", "-q"]);
	runGit(dir, ["add", "."]);
	runGit(dir, ["commit", "-q", "-m", "initial fixture"]);
	return dir;
}

/**
 * Independent test harness exercising Astrograph's public `callers` query on the controlled fixture.
 * Produces bounded observations keyed by rule, operation, case, specRevision and sourceRevision.
 */
async function observeReexportCallers(
	fixtureDir: string,
	specRevision: string,
	sourceRevision: string,
	opts: { breakResolver?: boolean } = {},
): Promise<EvidenceDocument> {
	const project = Project.open(fixtureDir, { create: true });
	try {
		await project.sync();
		const callersTool = getTool("callers");
		if (!callersTool) throw new Error("callers tool not registered");

		const observeTarget = (targetRef: string) => {
			const strict = project.graph.resolveStrict(targetRef, { requirePath: true });
			if (strict.status !== "exact" || !strict.symbol) {
				throw new Error(`target ${targetRef} did not resolve: ${strict.reason ?? strict.status}`);
			}
			// Verify public tool path is exercised cleanly and read-only.
			const rendered = callersTool.run(project.graph, { symbol: targetRef });
			expect(rendered).toContain(strict.symbol.qualifiedName);

			const edges = project.graph.callers(strict.symbol, 50);
			return {
				callers: edges.map((e) => ({
					path: e.path,
					symbol: e.symbol?.qualifiedName ?? "(file)",
					resolution: e.resolution,
				})),
			};
		};

		const positiveActual = opts.breakResolver ? { callers: [] } : observeTarget("src/original.ts:Widget");
		const negativeActual = observeTarget("src/unrelated.ts:Widget");

		const observations: ObservationRecord[] = [
			{
				rule: "navigation.reexport-alias",
				operation: "navigation.callers",
				case: "caller via imported-then-re-exported alias resolves to original declaration",
				status: "observed",
				actual: positiveActual,
				source: "test/evidence.test.ts:observeReexportCallers",
			},
			{
				rule: "navigation.reexport-alias",
				operation: "navigation.callers",
				case: "unrelated same-named declaration receives no caller from alias",
				status: "observed",
				actual: negativeActual,
				source: "test/evidence.test.ts:observeReexportCallers",
			},
		];

		return {
			version: 1,
			specRevision,
			sourceRevision,
			observations,
		};
	} finally {
		project.close();
	}
}

describe("evidence validation — schema, semantics and bounded payloads", () => {
	test("exports a Draft 2020-12 JSON Schema with additionalProperties: false", () => {
		expect(EVIDENCE_SCHEMA.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
		expect(EVIDENCE_SCHEMA.additionalProperties).toBe(false);
	});

	test("rejects missing actual on observed status, duplicate keys, command fields, and oversized payloads", () => {
		const missingActual = validateEvidenceSource(
			JSON.stringify({
				version: 1,
				specRevision: "sha256:abc",
				sourceRevision: "git:1234",
				observations: [{ rule: "r.one", operation: "op.one", case: "case 1", status: "observed" }],
			}),
			"missing-actual.json",
		);
		expect(missingActual.ok).toBe(false);
		if (!missingActual.ok) {
			expect(missingActual.diagnostics[0]?.stage).toBe("semantic");
			expect(missingActual.diagnostics[0]?.message).toContain('must include an "actual" value');
		}

		const duplicate = validateEvidenceSource(
			JSON.stringify({
				version: 1,
				specRevision: "sha256:abc",
				sourceRevision: "git:1234",
				observations: [
					{ rule: "r.one", operation: "op.one", case: "case 1", status: "observed", actual: true },
					{ rule: "r.one", operation: "op.one", case: "case 1", status: "observed", actual: false },
				],
			}),
			"dup.json",
		);
		expect(duplicate.ok).toBe(false);
		if (!duplicate.ok) {
			expect(duplicate.diagnostics[0]?.message).toContain("duplicate observation");
		}

		const commandField = validateEvidenceSource(
			JSON.stringify({
				version: 1,
				specRevision: "sha256:abc",
				sourceRevision: "git:1234",
				command: "bun test",
				observations: [],
			}),
			"cmd.json",
		);
		expect(commandField.ok).toBe(false);
		if (!commandField.ok) {
			expect(commandField.diagnostics[0]?.message).toContain('unsupported expression/command field "command"');
		}

		const huge = validateEvidenceSource(
			JSON.stringify({
				version: 1,
				specRevision: "sha256:abc",
				sourceRevision: "git:1234",
				observations: [
					{
						rule: "r.one",
						operation: "op.one",
						case: "case 1",
						status: "observed",
						actual: "x".repeat(MAX_OBSERVATION_BYTES + 100),
					},
				],
			}),
			"huge.json",
		);
		expect(huge.ok).toBe(false);
		if (!huge.ok) {
			expect(huge.diagnostics[0]?.message).toContain("exceeds bounded limit");
		}
	});
});

describe("evidence checks — values are compared as written (#77)", () => {
	const specWith = (expected: string) =>
		`{ "version": 1, "operations": [{ "id": "op.one", "title": "One" }], "rules": [{
  "id": "rule.one", "title": "One", "rationale": "Values must survive reading.", "operations": ["op.one"],
  "examples": [{ "name": "case", "input": {}, "expected": ${expected} }] }] }`;

	/** Runs \`spec check\` on one observation recorded at the current spec and source revisions. */
	async function check(expected: string, actual: string) {
		const dir = mkdtempSync(join(workRoot, "values-"));
		writeFiles(dir, { "project/a.ts": "export const a = 1;\n", "spec.yaml": specWith(expected) });
		const spec = validateSpecFile(join(dir, "spec.yaml"));
		const specRevision = spec.ok ? computeSpecRevision(spec.document) : "sha256:rejected-spec";
		const { revision } = computeSourceRevision(join(dir, "project"));
		writeFiles(dir, {
			"evidence.json": `{ "version": 1, "specRevision": "${specRevision}", "sourceRevision": "${revision}", "observations": [
  { "rule": "rule.one", "operation": "op.one", "case": "case", "status": "observed",
    "actual": ${actual} }] }`,
		});
		const res = await runSpec(["check", "spec.yaml", "--evidence", "evidence.json", "--path", "project"], { cwd: dir });
		return { exitCode: res.exitCode, stdout: Bun.stripANSI(res.stdout), stderr: Bun.stripANSI(res.stderr) };
	}

	test.each([
		['{ "__proto__": { "admin": false }, "ok": true }', '{ "__proto__": { "admin": true }, "ok": true }'],
		['{ "__proto__": 1, "ok": true }', '{ "ok": true }'],
		['{ "user": [{ "__proto__": null }] }', '{ "user": [{}] }'],
	])("__proto__ is compared as data: expected %s, actual %s", async (expected, actual) => {
		const different = await check(expected, actual);
		expect(different.stdout).toContain("0 pass · 1 mismatch · 0 stale · 0 missing");
		expect(different.stdout).toContain('"__proto__"');
		expect(different.exitCode).toBe(1);

		const same = await check(expected, expected);
		expect(same.stdout).toContain("1 pass · 0 mismatch · 0 stale · 0 missing");
		expect(same.exitCode).toBe(0);
	});

	test.each([
		["9007199254740993", "9007199254740992"],
		["1e-400", "0"],
		["0.1000000000000000055", "0.1"],
	])("number %s is rejected instead of being compared as %s", async (written, read) => {
		const inSpec = await check(written, read);
		expect(inSpec.stdout).toBe("");
		expect(inSpec.stderr).toContain("spec.yaml:3:59");
		expect(inSpec.stderr).toContain(`number "${written}" would be read as ${read}`);
		expect(inSpec.stderr).toContain("quote it");
		expect(inSpec.exitCode).toBe(1);

		const inEvidence = await check(read, written);
		expect(inEvidence.stdout).toBe("");
		expect(inEvidence.stderr).toContain("evidence.json:3:15");
		expect(inEvidence.stderr).toContain(`number "${written}" would be read as ${read}`);
		expect(inEvidence.exitCode).toBe(1);
	});

	test("another spelling of the same number still passes", async () => {
		const res = await check("[1.0, 1e2, -0]", "[1, 100, 0]");
		expect(res.stdout).toContain("1 pass · 0 mismatch · 0 stale · 0 missing");
		expect(res.exitCode).toBe(0);
	});
});

describe("evidence checks — real end-to-end #20 re-export alias pilot and working-tree revisions", () => {
	test("passes on current behavior, catches broken resolver, and turns stale on uncommitted edits or spec changes", async () => {
		const specRes = validateSpecFile(PILOT_SPEC_PATH, "navigation-callers.yaml");
		expect(specRes.ok).toBe(true);
		if (!specRes.ok) return;

		const fixtureDir = createReexportGitFixture("reexport-pilot");
		// Confirm the indexed fixture contains zero Astrograph annotations or runtime dependencies.
		for (const file of ["src/original.ts", "src/barrel.ts", "src/consumer.ts", "src/unrelated.ts"]) {
			const content = readFileSync(join(fixtureDir, file), "utf8");
			expect(content).not.toContain("astrograph");
			expect(content).not.toContain("navigation.");
		}

		const specRevision = computeSpecRevision(specRes.document);
		const cleanRev = computeSourceRevision(fixtureDir);
		expect(cleanRev.kind).toBe("git-clean");
		expect(cleanRev.revision).toMatch(/^git:[0-9a-f]{40}$/);

		// 1. Run real end-to-end observation through public `callers` operation.
		const evidence = await observeReexportCallers(fixtureDir, specRevision, cleanRev.revision);

		// Creating `.astrograph/` during indexing must NOT dirty the source revision!
		expect(computeSourceRevision(fixtureDir).revision).toBe(cleanRev.revision);

		const evidenceFile = join(workRoot, "pilot-evidence.json");
		writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2), "utf8");

		const passCli = await runSpec(["check", PILOT_SPEC_PATH, "--evidence", evidenceFile, "--path", fixtureDir], {
			cwd: REPO_ROOT,
		});
		const passOut = Bun.stripANSI(passCli.stdout);
		expect(passCli.exitCode).toBe(0);
		expect(passOut).toContain("2 pass · 0 mismatch · 0 stale · 0 missing");
		expect(passOut).toContain("[pass] navigation.reexport-alias · caller via imported-then-re-exported alias");
		expect(passOut).toContain("[pass] navigation.reexport-alias · unrelated same-named declaration");

		// 2. Intentionally wrong observed outcome (simulating broken resolver) -> mismatch with expected vs actual.
		const brokenEvidence = await observeReexportCallers(fixtureDir, specRevision, cleanRev.revision, {
			breakResolver: true,
		});
		const brokenFile = join(workRoot, "pilot-broken.json");
		writeFileSync(brokenFile, JSON.stringify(brokenEvidence, null, 2), "utf8");

		const brokenCli = await runSpec(["check", PILOT_SPEC_PATH, "--evidence", brokenFile, "--path", fixtureDir], {
			cwd: REPO_ROOT,
		});
		const brokenOut = Bun.stripANSI(brokenCli.stdout);
		expect(brokenCli.exitCode).toBe(1);
		expect(brokenOut).toContain("1 pass · 1 mismatch · 0 stale · 0 missing");
		expect(brokenOut).toContain("[mismatch]");
		expect(brokenOut).toContain(
			'expected: {"callers":[{"path":"src/consumer.ts","resolution":"exact","symbol":"renderPage"}]}',
		);
		expect(brokenOut).toContain('actual:   {"callers":[]}');

		// 3. Changing the expected caller in the spec:
		//    (a) Reusing the old evidence -> stale (spec-revision).
		const editedSpecText = readFileSync(PILOT_SPEC_PATH, "utf8").replace("symbol: renderPage", "symbol: wrongCaller");
		const editedSpecFile = join(workRoot, "edited-spec.yaml");
		writeFileSync(editedSpecFile, editedSpecText, "utf8");

		const staleSpecCli = await runSpec(["check", editedSpecFile, "--evidence", evidenceFile, "--path", fixtureDir], {
			cwd: REPO_ROOT,
		});
		const staleSpecOut = Bun.stripANSI(staleSpecCli.stdout);
		expect(staleSpecCli.exitCode).toBe(1);
		expect(staleSpecOut).toContain("0 pass · 0 mismatch · 2 stale · 0 missing");
		expect(staleSpecOut).toContain("[stale]");
		expect(staleSpecOut).toContain("spec revision:");

		//    (b) Re-observing against the edited spec -> visible mismatch!
		const editedSpecRes = validateSpecSource(editedSpecText, "edited-spec.yaml");
		expect(editedSpecRes.ok).toBe(true);
		if (!editedSpecRes.ok) return;
		const editedSpecRev = computeSpecRevision(editedSpecRes.document);
		const freshForEdited = await observeReexportCallers(fixtureDir, editedSpecRev, cleanRev.revision);
		const mismatchEval = evaluateEvidence({
			spec: editedSpecRes.document,
			sourceRevision: cleanRev.revision,
			evidence: freshForEdited,
		});
		expect(mismatchEval.passed).toBe(false);
		expect(mismatchEval.counts.mismatch).toBe(1);
		expect(mismatchEval.counts.pass).toBe(1);

		// 4. Edit the fixture WITHOUT committing: source revision changes to git:<HEAD>+dirty:<digest>,
		//    so the prior observation CANNOT pass and is reported as stale!
		writeFileSync(
			join(fixtureDir, "src/consumer.ts"),
			'import { AliasedWidget } from "./barrel";\nexport function renderPage() { /* edited */ return new AliasedWidget(); }\n',
			"utf8",
		);
		const dirtyRev = computeSourceRevision(fixtureDir);
		expect(dirtyRev.kind).toBe("git-dirty");
		expect(dirtyRev.revision).toMatch(/^git:[0-9a-f]{40}\+dirty:[0-9a-f]{16}$/);
		expect(dirtyRev.dirtyFiles).toEqual(["src/consumer.ts"]);
		expect(dirtyRev.revision).not.toBe(cleanRev.revision);

		const staleSourceCli = await runSpec(["check", PILOT_SPEC_PATH, "--evidence", evidenceFile, "--path", fixtureDir], {
			cwd: REPO_ROOT,
		});
		const staleSourceOut = Bun.stripANSI(staleSourceCli.stdout);
		expect(staleSourceCli.exitCode).toBe(1);
		expect(staleSourceOut).toContain("0 pass · 0 mismatch · 2 stale · 0 missing");
		expect(staleSourceOut).toContain("source revision:");
		expect(staleSourceOut).toContain("+dirty:");
	});

	test("computes deterministic tree revision outside git and changes on file edits", () => {
		const plainDir = mkdtempSync(join(workRoot, "non-git-"));
		writeFiles(plainDir, { "src/a.ts": "export const x = 1;\n" });

		const rev1 = computeSourceRevision(plainDir);
		expect(rev1.kind).toBe("tree");
		expect(rev1.revision).toMatch(/^tree:[0-9a-f]{64}$/);
		expect(computeSourceRevision(plainDir).revision).toBe(rev1.revision);

		writeFiles(plainDir, { "src/a.ts": "export const x = 2;\n" });
		const rev2 = computeSourceRevision(plainDir);
		expect(rev2.revision).not.toBe(rev1.revision);
	});
});

describe("evidence checks — non-pass statuses, partial operations and side-effect rejection", () => {
	test("reports per-operation outcomes (one observed, one missing) and never passes skipped, setup-failed, or error", () => {
		const specRes = validateSpecSource(
			`
version: 1
operations:
  - id: nav.callers
    title: Query callers
  - id: nav.impact
    title: Query impact
rules:
  - id: nav.consistency
    title: Both operations cover key symbols
    rationale: Keep observations per operation separate.
    operations:
      - nav.callers
      - nav.impact
    examples:
      - name: case-pass
        input: { symbol: "A" }
        expected: { ok: true }
      - name: case-skipped
        input: { symbol: "B" }
        expected: { ok: true }
      - name: case-setup-failed
        input: { symbol: "C" }
        expected: { ok: true }
      - name: case-error
        input: { symbol: "D" }
        expected: { ok: true }
`,
			"multi-op.yaml",
		);
		expect(specRes.ok).toBe(true);
		if (!specRes.ok) return;

		const specRevision = computeSpecRevision(specRes.document);
		const sourceRevision = "git:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

		// Only nav.callers has observations; nav.impact has none.
		const evidence: EvidenceDocument = {
			version: 1,
			specRevision,
			sourceRevision,
			observations: [
				{
					rule: "nav.consistency",
					operation: "nav.callers",
					case: "case-pass",
					status: "observed",
					actual: { ok: true },
				},
				{
					rule: "nav.consistency",
					operation: "nav.callers",
					case: "case-skipped",
					status: "skipped",
					message: "skipped in test suite",
				},
				{
					rule: "nav.consistency",
					operation: "nav.callers",
					case: "case-setup-failed",
					status: "setup-failed",
					message: "database fixture failed to initialize",
				},
				{
					rule: "nav.consistency",
					operation: "nav.callers",
					case: "case-error",
					status: "error",
					message: "unexpected runtime throw",
				},
			],
		};

		const ev = evaluateEvidence({
			spec: specRes.document,
			sourceRevision,
			evidence,
		});

		expect(ev.passed).toBe(false);
		expect(ev.counts).toEqual({
			pass: 1,
			mismatch: 0,
			stale: 0,
			missing: 4,
			skipped: 1,
			"setup-failed": 1,
			error: 1,
		});

		const callersOp = ev.operations.find((o) => o.operation === "nav.callers");
		const impactOp = ev.operations.find((o) => o.operation === "nav.impact");
		expect(callersOp?.counts.pass).toBe(1);
		expect(callersOp?.counts.skipped).toBe(1);
		expect(callersOp?.counts["setup-failed"]).toBe(1);
		expect(callersOp?.counts.error).toBe(1);
		expect(impactOp?.counts.missing).toBe(4);
		expect(impactOp?.counts.pass).toBe(0);
	});

	test("side-effect rejection: catches an unwanted write when a rejected operation mutates state", () => {
		const specRes = validateSpecFile(TURNOVER_SPEC_PATH, "rooms-turnover.yaml");
		expect(specRes.ok).toBe(true);
		if (!specRes.ok) return;

		const specRevision = computeSpecRevision(specRes.document);
		const sourceRevision = "git:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

		interface BookingResult {
			allowed: boolean;
			calendarChanged: boolean;
		}
		const runCalendar = (mode: "clean" | "leaky-reschedule", op: string, gapMinutes: number): BookingResult => {
			let savedSlot = 0;
			const before = savedSlot;
			const allowed = gapMinutes >= 15;
			if (allowed) {
				savedSlot = gapMinutes;
			} else if (mode === "leaky-reschedule" && op === "rooms.reschedule") {
				// Buggy path: rejects the request (`allowed: false`) yet still writes to the calendar!
				savedSlot = gapMinutes;
			}
			return { allowed, calendarChanged: savedSlot !== before };
		};

		const runHarness = (mode: "clean" | "leaky-reschedule"): EvidenceDocument => {
			const observations: ObservationRecord[] = [];
			for (const rule of specRes.document.rules) {
				for (const example of rule.examples) {
					const gap = (example.input as { gapMinutes: number }).gapMinutes;
					for (const op of rule.operations) {
						const actual = runCalendar(mode, op, gap);
						observations.push({
							rule: rule.id,
							operation: op,
							case: example.name,
							status: "observed",
							actual: { allowed: actual.allowed, calendarChanged: actual.calendarChanged },
							source: `harness:${mode}`,
						});
					}
				}
			}
			return { version: 1, specRevision, sourceRevision, observations };
		};

		// Clean implementation: rejection performs no write -> all 6 cases pass.
		const cleanEval = evaluateEvidence({
			spec: specRes.document,
			sourceRevision,
			evidence: runHarness("clean"),
		});
		expect(cleanEval.passed).toBe(true);
		expect(cleanEval.counts.pass).toBe(6);

		// Leaky reschedule: rejects 14 minutes but still mutates calendar -> caught as mismatch on rooms.reschedule!
		const leakyEval = evaluateEvidence({
			spec: specRes.document,
			sourceRevision,
			evidence: runHarness("leaky-reschedule"),
		});
		expect(leakyEval.passed).toBe(false);
		expect(leakyEval.counts.pass).toBe(5);
		expect(leakyEval.counts.mismatch).toBe(1);
		const failedCase = leakyEval.cases.find((c) => c.outcome === "mismatch");
		expect(failedCase?.operation).toBe("rooms.reschedule");
		expect(failedCase?.caseName).toBe("14 minutes between bookings is rejected");
		expect(failedCase?.expected).toEqual({ allowed: false, calendarChanged: false });
		expect(failedCase?.actual).toEqual({ allowed: false, calendarChanged: true });
	});
});
