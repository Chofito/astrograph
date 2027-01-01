import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
	chmodSync,
	type Dirent,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runSpec } from "../src/cli/spec";
import { Project } from "../src/core";
import { estimateTokens } from "../src/format";
import {
	computeSourceRevision,
	computeSpecRevision,
	diffDirectoryFiles,
	type EvidenceDocument,
	formatChangeReview,
	listGitChangedFiles,
	readGitFileAtRef,
	reviewChange,
	validateBindingsSource,
	validateSpecSource,
} from "../src/spec";

const workRoot = mkdtempSync(join(tmpdir(), "astrograph-review-test-"));
afterAll(() => rmSync(workRoot, { recursive: true, force: true }));

function createProjectDir(prefix: string, files: Record<string, string>): string {
	const dir = mkdtempSync(join(workRoot, `${prefix}-`));
	for (const [rel, content] of Object.entries(files)) {
		const abs = join(dir, rel);
		mkdirSync(dirname(abs), { recursive: true });
		writeFileSync(abs, content, "utf8");
	}
	return dir;
}

function runGit(dir: string, args: string[]): string {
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

function mustSpec(yaml: string, file: string) {
	const res = validateSpecSource(yaml, file);
	if (!res.ok) throw new Error(`invalid spec ${file}: ${res.diagnostics.map((d) => d.message).join("; ")}`);
	return res;
}

function mustBindings(yaml: string, file: string) {
	const res = validateBindingsSource(yaml, file);
	if (!res.ok) throw new Error(`invalid bindings ${file}: ${res.diagnostics.map((d) => d.message).join("; ")}`);
	return res.document;
}

const BASELINE_SPEC = `version: 1
operations:
  - id: rooms.create
    title: Create booking
  - id: rooms.reschedule
    title: Reschedule booking
rules:
  - id: rooms.turnover
    title: Minimum 15-minute room turnover
    rationale: Rooms need 15 minutes between reservations; rejecting shorter gaps leaves the calendar unchanged.
    operations:
      - rooms.create
      - rooms.reschedule
    examples:
      - name: 14 minutes rejected
        input:
          gapMinutes: 14
        expected:
          allowed: false
          calendarChanged: false
      - name: 15 minutes allowed
        input:
          gapMinutes: 15
        expected:
          allowed: true
          calendarChanged: true
`;

const BASELINE_BINDINGS = `version: 1
bindings:
  - operation: rooms.create
    symbol: src/booking.ts:createBooking
  - operation: rooms.reschedule
    symbol: src/booking.ts:BookingService.uniqueRescheduleSlot
`;

const BASELINE_FILES: Record<string, string> = {
	"specs/rooms.yaml": BASELINE_SPEC,
	"specs/rooms.bindings.yaml": BASELINE_BINDINGS,
	"DECISIONS.md": "# Decisions\n\n- Keep a 15-minute room turnover.\n",
	"NOTES.md": "# Untouched notes\n\nGeneral operational notes.\n",
	"src/booking.ts": `
function checkTurnover(gap: number): boolean {
	return gap >= 15;
}

export function createBooking(gap: number) {
	const allowed = checkTurnover(gap);
	return { allowed, calendarChanged: allowed };
}

export class BookingService {
	uniqueRescheduleSlot(gap: number) {
		const allowed = checkTurnover(gap);
		return { allowed, calendarChanged: allowed };
	}
}
`,
	"src/api.ts": `
import { createBooking } from "./booking";

export function handleCreateRoute(gap: number) {
	return createBooking(gap);
}
`,
	"src/untyped-caller.ts": `
export function forwardReschedule(svc: any, gap: number) {
	return svc.uniqueRescheduleSlot(gap);
}
`,
	"test/booking.test.ts": `
import { describe, test } from "bun:test";
import { createBooking } from "../src/booking";

describe("booking turnover", () => {
	test("checks createBooking turnover", () => {
		createBooking(15);
	});
});
`,
};

function makePassingEvidence(
	specYaml: string,
	sourceRevision: string,
	overrides?: Record<string, unknown>,
): EvidenceDocument {
	const parsed = mustSpec(specYaml, "spec.yaml");
	const specRevision = computeSpecRevision(parsed.document);
	const observations = [];
	for (const rule of parsed.document.rules) {
		for (const ex of rule.examples) {
			const ops = ex.operation ? [ex.operation] : rule.operations;
			for (const op of ops) {
				const overrideKey = `${rule.id}|${op}|${ex.name}`;
				observations.push({
					rule: rule.id,
					operation: op,
					case: ex.name,
					status: "observed" as const,
					actual: (overrides?.[overrideKey] ?? ex.expected) as EvidenceDocument["observations"][number]["actual"],
					source: "test/booking.test.ts",
				});
			}
		}
	}
	return { version: 1, specRevision, sourceRevision, observations };
}

describe("change review — baseline vs proposed synthetic revisions", () => {
	test("helper rename and untouched Markdown files generate zero drift warnings", async () => {
		const baseDir = createProjectDir("helper-base", BASELINE_FILES);
		const propDir = createProjectDir("helper-prop", {
			...BASELINE_FILES,
			"src/booking.ts": (BASELINE_FILES["src/booking.ts"] ?? "").replaceAll("checkTurnover", "verifyTurnoverGap"),
		});

		const baseProj = Project.open(baseDir, { create: true });
		const propProj = Project.open(propDir, { create: true });
		try {
			await baseProj.sync();
			await propProj.sync();

			const baseSpec = mustSpec(BASELINE_SPEC, "baseline:specs/rooms.yaml");
			const propSpec = mustSpec(BASELINE_SPEC, "specs/rooms.yaml");
			const bindings = mustBindings(BASELINE_BINDINGS, "specs/rooms.bindings.yaml");
			const propRev = computeSourceRevision(propDir).revision;
			const evidence = makePassingEvidence(BASELINE_SPEC, propRev);
			const changedFiles = diffDirectoryFiles(baseDir, propDir);

			expect(changedFiles).toEqual(["src/booking.ts"]);

			const report = reviewChange({
				baseline: {
					label: "rev1",
					spec: baseSpec.document,
					specFile: "baseline:specs/rooms.yaml",
					specSourceMap: baseSpec.sourceMap,
					bindings,
					bindingsFile: "baseline:specs/rooms.bindings.yaml",
					graph: baseProj.graph,
					sourceRevision: computeSourceRevision(baseDir).revision,
				},
				proposed: {
					label: "rev2",
					spec: propSpec.document,
					specFile: "specs/rooms.yaml",
					specSourceMap: propSpec.sourceMap,
					bindings,
					bindingsFile: "specs/rooms.bindings.yaml",
					graph: propProj.graph,
					sourceRevision: propRev,
					evidence,
					evidenceFile: "evidence.json",
				},
				changedFiles,
			});

			expect(report.hasDrift).toBe(false);
			expect(report.counts.driftWarnings).toBe(0);
			expect(report.counts.passingCases).toBe(4);
			expect(report.removedSymbols).toEqual([]);
			expect(report.unmappedEntries).toEqual([]);
			// Still surfaces affected unchanged callers (exact + inferred) and candidate tests.
			expect(report.unchangedCallers.some((c) => c.path === "src/api.ts" && c.resolution === "exact")).toBe(true);
			expect(
				report.unchangedCallers.some((c) => c.path === "src/untyped-caller.ts" && c.resolution === "inferred"),
			).toBe(true);

			const text = formatChangeReview(report);
			expect(text).toContain("NO DRIFT DETECTED");
			expect(text).toContain("[inferred]");
			expect(text).toContain("test/booking.test.ts");
			expect(text).not.toContain("NOTES.md");
		} finally {
			baseProj.close();
			propProj.close();
		}
	});

	test("keeps baseline expectations separately visible when proposed spec, code and tests change together and pass", async () => {
		const changedSpecYaml = BASELINE_SPEC.replace(
			"      - name: 15 minutes allowed\n        input:\n          gapMinutes: 15\n        expected:\n          allowed: true\n          calendarChanged: true",
			"      - name: 15 minutes allowed\n        input:\n          gapMinutes: 15\n        expected:\n          allowed: false\n          calendarChanged: false",
		);
		const baseDir = createProjectDir("green-base", BASELINE_FILES);
		const propDir = createProjectDir("green-prop", {
			...BASELINE_FILES,
			"specs/rooms.yaml": changedSpecYaml,
			"src/booking.ts": (BASELINE_FILES["src/booking.ts"] ?? "").replaceAll("gap >= 15", "gap >= 20"),
			"DECISIONS.md": "# Decisions\n\n- Proposed: increase turnover to 20 minutes.\n",
		});

		const baseProj = Project.open(baseDir, { create: true });
		const propProj = Project.open(propDir, { create: true });
		try {
			await baseProj.sync();
			await propProj.sync();

			const baseSpec = mustSpec(BASELINE_SPEC, "baseline:specs/rooms.yaml");
			const propSpec = mustSpec(changedSpecYaml, "specs/rooms.yaml");
			const bindings = mustBindings(BASELINE_BINDINGS, "specs/rooms.bindings.yaml");
			const propRev = computeSourceRevision(propDir).revision;
			// Proposed suite is 100% green against the changed spec!
			const greenEvidence = makePassingEvidence(changedSpecYaml, propRev);

			const report = reviewChange({
				baseline: {
					label: "baseline",
					spec: baseSpec.document,
					specFile: "baseline:specs/rooms.yaml",
					specSourceMap: baseSpec.sourceMap,
					bindings,
					graph: baseProj.graph,
				},
				proposed: {
					label: "proposed",
					spec: propSpec.document,
					specFile: "specs/rooms.yaml",
					specSourceMap: propSpec.sourceMap,
					bindings,
					graph: propProj.graph,
					sourceRevision: propRev,
					evidence: greenEvidence,
					evidenceFile: "proposed-evidence.json",
				},
				changedFiles: diffDirectoryFiles(baseDir, propDir),
			});

			expect(report.proposedSuiteGreen).toBe(true);
			expect(report.hasDrift).toBe(true);
			expect(report.counts.changedExpectations).toBe(2);
			expect(report.counts.passingCases).toBe(2);

			const text = formatChangeReview(report);
			expect(text).toContain("DRIFT DETECTED");
			expect(text).toContain("[expectation-changed] 15 minutes allowed");
			expect(text).toContain("baseline:specs/rooms.yaml:");
			expect(text).toContain("specs/rooms.yaml:");
			expect(text).toContain("baseline expected");
			expect(text).toContain('{"allowed":true,"calendarChanged":true}');
			expect(text).toContain("proposed expected");
			expect(text).toContain('{"allowed":false,"calendarChanged":false}');
			expect(text).toContain("proposed suite green; contradicts baseline");
			expect(text).toContain("DECISIONS.md (decision)");
		} finally {
			baseProj.close();
			propProj.close();
		}
	});

	test("reports removed baseline case with original source and expectation even when proposed suite is green", async () => {
		const trimmedSpecYaml = `version: 1
operations:
  - id: rooms.create
    title: Create booking
  - id: rooms.reschedule
    title: Reschedule booking
rules:
  - id: rooms.turnover
    title: Minimum 15-minute room turnover
    rationale: Rooms need 15 minutes between reservations; rejecting shorter gaps leaves the calendar unchanged.
    operations:
      - rooms.create
      - rooms.reschedule
    examples:
      - name: 15 minutes allowed
        input:
          gapMinutes: 15
        expected:
          allowed: true
          calendarChanged: true
`;
		const baseSpec = mustSpec(BASELINE_SPEC, "baseline:specs/rooms.yaml");
		const propSpec = mustSpec(trimmedSpecYaml, "specs/rooms.yaml");
		const bindings = mustBindings(BASELINE_BINDINGS, "specs/rooms.bindings.yaml");
		const propRev = "git:1111111111111111111111111111111111111111";
		const greenEvidence = makePassingEvidence(trimmedSpecYaml, propRev);

		const report = reviewChange({
			baseline: {
				label: "baseline",
				spec: baseSpec.document,
				specFile: "baseline:specs/rooms.yaml",
				specSourceMap: baseSpec.sourceMap,
				bindings,
			},
			proposed: {
				label: "proposed",
				spec: propSpec.document,
				specFile: "specs/rooms.yaml",
				specSourceMap: propSpec.sourceMap,
				bindings,
				sourceRevision: propRev,
				evidence: greenEvidence,
			},
		});

		expect(report.proposedSuiteGreen).toBe(true);
		expect(report.hasDrift).toBe(true);
		expect(report.counts.removedBaselineCases).toBe(2);

		const text = formatChangeReview(report);
		expect(text).toContain("[removed-baseline-case] 14 minutes rejected");
		expect(text).toContain("baseline source:   baseline:specs/rooms.yaml:");
		expect(text).toContain('baseline expected: {"allowed":false,"calendarChanged":false}');
		expect(text).toContain("baseline case removed while proposed suite passes");
	});

	test("distinguishes spec-only change, stale evidence, extra unmapped entry, removed binding, removed symbol, contradiction, missing evidence, and planned work", async () => {
		const proposedSpecYaml = `version: 1
operations:
  - id: rooms.create
    title: Create booking
  - id: rooms.reschedule
    title: Reschedule booking
  - id: rooms.archive
    title: Archive old bookings
rules:
  - id: rooms.turnover
    title: Minimum 15-minute room turnover
    rationale: Rooms need 15 minutes between reservations; rejecting shorter gaps leaves the calendar unchanged.
    operations:
      - rooms.create
      - rooms.reschedule
    examples:
      - name: 14 minutes rejected
        input:
          gapMinutes: 14
        expected:
          allowed: false
          calendarChanged: false
      - name: 15 minutes allowed
        input:
          gapMinutes: 15
        expected:
          allowed: true
          calendarChanged: true
  - id: rooms.retention
    title: Planned retention policy
    rationale: Archiving is planned for next sprint.
    operations:
      - rooms.archive
    examples:
      - name: archive older than 90 days
        input:
          ageDays: 91
        expected:
          archived: true
`;

		// Proposed bindings removes rooms.reschedule binding; src/booking.ts also adds an extra exported entry
		// `importBookings` (plus a private helper `parseImportRow` that must NOT trigger a warning) and removes `BookingService.uniqueRescheduleSlot`.
		const proposedBindingsYaml = `version: 1
bindings:
  - operation: rooms.create
    symbol: src/booking.ts:createBooking
`;

		const baseDir = createProjectDir("full-base", BASELINE_FILES);
		const propDir = createProjectDir("full-prop", {
			...BASELINE_FILES,
			"specs/rooms.yaml": proposedSpecYaml,
			"specs/rooms.bindings.yaml": proposedBindingsYaml,
			"src/booking.ts": `
function checkTurnover(gap: number): boolean {
	return gap >= 15;
}

function parseImportRow(raw: string): number {
	return Number(raw);
}

export function createBooking(gap: number) {
	const allowed = checkTurnover(gap);
	return { allowed, calendarChanged: allowed };
}

export function importBookings(raw: string) {
	return createBooking(parseImportRow(raw));
}
`,
		});

		const baseProj = Project.open(baseDir, { create: true });
		const propProj = Project.open(propDir, { create: true });
		try {
			await baseProj.sync();
			await propProj.sync();

			const baseSpec = mustSpec(BASELINE_SPEC, "baseline:specs/rooms.yaml");
			const propSpec = mustSpec(proposedSpecYaml, "specs/rooms.yaml");
			const baseBindings = mustBindings(BASELINE_BINDINGS, "baseline:specs/rooms.bindings.yaml");
			const propBindings = mustBindings(proposedBindingsYaml, "specs/rooms.bindings.yaml");
			const baseRev = computeSourceRevision(baseDir).revision;
			const propRev = computeSourceRevision(propDir).revision;
			const propSpecRev = computeSpecRevision(propSpec.document);

			// Mixed evidence:
			// - rooms.create / 14 minutes rejected -> observed contradiction
			// - rooms.create / 15 minutes allowed -> stale source revision (from baseline!)
			// - rooms.reschedule -> missing evidence (and binding was removed!)
			// - rooms.archive -> unbound + no evidence -> planned work!
			const mixedEvidence: EvidenceDocument = {
				version: 1,
				specRevision: propSpecRev,
				sourceRevision: propRev,
				observations: [
					{
						rule: "rooms.turnover",
						operation: "rooms.create",
						case: "14 minutes rejected",
						status: "observed",
						actual: { allowed: false, calendarChanged: true },
						source: "test/booking.test.ts",
					},
					{
						rule: "rooms.turnover",
						operation: "rooms.create",
						case: "15 minutes allowed",
						status: "observed",
						actual: { allowed: true, calendarChanged: true },
						sourceRevision: baseRev,
						source: "test/booking.test.ts",
					},
				],
			};

			const report = reviewChange({
				baseline: {
					label: "baseline",
					spec: baseSpec.document,
					specFile: "baseline:specs/rooms.yaml",
					specSourceMap: baseSpec.sourceMap,
					bindings: baseBindings,
					graph: baseProj.graph,
					sourceRevision: baseRev,
				},
				proposed: {
					label: "proposed",
					spec: propSpec.document,
					specFile: "specs/rooms.yaml",
					specSourceMap: propSpec.sourceMap,
					bindings: propBindings,
					graph: propProj.graph,
					sourceRevision: propRev,
					evidence: mixedEvidence,
				},
				changedFiles: diffDirectoryFiles(baseDir, propDir),
			});

			expect(report.hasDrift).toBe(true);
			expect(report.counts.contradictions).toBe(1);
			expect(report.counts.staleEvidence).toBe(1);
			expect(report.counts.missingEvidence).toBe(2); // rooms.reschedule's 2 cases
			expect(report.counts.plannedCases).toBe(1); // rooms.archive
			expect(report.counts.removedBindings).toBe(1); // rooms.reschedule
			expect(report.counts.unmappedEntries).toBe(1); // importBookings only, NOT parseImportRow!
			expect(report.unmappedEntries.map((u) => u.symbol.qualifiedName)).toEqual(["importBookings"]);
			expect(report.removedSymbols.some((r) => r.symbol.qualifiedName === "BookingService.uniqueRescheduleSlot")).toBe(
				true,
			);
			const removedResched = report.removedSymbols.find(
				(r) => r.symbol.qualifiedName === "BookingService.uniqueRescheduleSlot",
			);
			expect(removedResched?.wasBoundOperations).toEqual(["rooms.reschedule"]);
			expect(
				removedResched?.baselineCallers.some((c) => c.path === "src/untyped-caller.ts" && c.resolution === "inferred"),
			).toBe(true);

			const text = formatChangeReview(report);
			expect(text).toContain("[contradiction] 14 minutes rejected");
			expect(text).toContain("[stale-evidence] 15 minutes allowed");
			expect(text).toContain(
				"[removed-binding] previously bound to: src/booking.ts:BookingService.uniqueRescheduleSlot",
			);
			expect(text).toContain("[planned] archive older than 90 days");
			expect(text).toContain("[unmapped-entry] src/booking.ts:importBookings");
			expect(text).not.toContain("parseImportRow");
			expect(text).toContain("[removed-symbol] src/booking.ts:BookingService.uniqueRescheduleSlot");
			expect(text).toContain("src/untyped-caller.ts:3 forwardReschedule [inferred]");
		} finally {
			baseProj.close();
			propProj.close();
		}
	});

	test("CLI spec review --base compares against a git ref without changing checked-out branch and respects --max-tokens", async () => {
		const repoDir = createProjectDir("git-review", BASELINE_FILES);
		runGit(repoDir, ["init", "-q", "-b", "main"]);
		runGit(repoDir, ["add", "."]);
		runGit(repoDir, ["commit", "-q", "-m", "baseline"]);

		runGit(repoDir, ["checkout", "-q", "-b", "feat/spec-change"]);
		// Spec-only change on feature branch: edit expectation without updating code or evidence!
		const specOnlyChanged = BASELINE_SPEC.replace(
			"allowed: true\n          calendarChanged: true",
			"allowed: false\n          calendarChanged: false",
		);
		writeFileSync(join(repoDir, "specs/rooms.yaml"), specOnlyChanged, "utf8");
		runGit(repoDir, ["add", "specs/rooms.yaml"]);
		runGit(repoDir, ["commit", "-q", "-m", "spec-only change"]);

		const branchBefore = runGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
		const headBefore = runGit(repoDir, ["rev-parse", "HEAD"]);
		expect(branchBefore).toBe("feat/spec-change");

		// Index the proposed project so graph queries work.
		const proj = Project.open(repoDir, { create: true });
		await proj.sync();
		proj.close();

		// Supply stale baseline evidence (from baseline spec revision).
		const baseRev = `git:${runGit(repoDir, ["rev-parse", "main"])}`;
		const staleEvidence = makePassingEvidence(BASELINE_SPEC, baseRev);
		const evidencePath = join(workRoot, "git-stale-evidence.json");
		writeFileSync(evidencePath, JSON.stringify(staleEvidence, null, 2), "utf8");

		const res = await runSpec(
			[
				"review",
				"specs/rooms.yaml",
				"--base",
				"main",
				"--bindings",
				"specs/rooms.bindings.yaml",
				"--evidence",
				evidencePath,
				"--doc",
				"DECISIONS.md",
				"--path",
				repoDir,
			],
			{ cwd: repoDir },
		);

		expect(res.exitCode).toBe(0);
		expect(res.stderr).toBe("");
		const out = Bun.stripANSI(res.stdout);
		expect(out).toContain("Change review: main →");
		expect(out).toContain("DRIFT DETECTED");
		expect(out).toContain("[expectation-changed] 15 minutes allowed");
		expect(out).toContain("[stale-evidence] 14 minutes rejected");
		expect(out).toContain("DECISIONS.md (decision)");

		// Verify checked-out branch and HEAD were NEVER modified!
		expect(runGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe(branchBefore);
		expect(runGit(repoDir, ["rev-parse", "HEAD"])).toBe(headBefore);

		// Tight token budget bounds output and announces omitted sections explicitly.
		const tight = await runSpec(
			[
				"review",
				"specs/rooms.yaml",
				"--base",
				"main",
				"--bindings",
				"specs/rooms.bindings.yaml",
				"--evidence",
				evidencePath,
				"--path",
				repoDir,
				"--max-tokens",
				"220",
			],
			{ cwd: repoDir },
		);
		expect(tight.exitCode).toBe(0);
		const tightOut = Bun.stripANSI(tight.stdout);
		expect(tightOut).toContain("omitted (budget reached; raise --max-tokens");
		expect(estimateTokens(tightOut)).toBeLessThan(350);
	});

	test("CLI spec review --base-dir uses the baseline index when the path is an alias", async () => {
		const baseDir = createProjectDir("alias-base", BASELINE_FILES);
		const { "src/untyped-caller.ts": _removed, ...remaining } = BASELINE_FILES;
		const propDir = createProjectDir("alias-prop", remaining);
		for (const dir of [baseDir, propDir]) {
			const project = Project.open(dir, { create: true });
			await project.sync();
			project.close();
		}
		const alias = join(workRoot, "alias");
		symlinkSync(baseDir, alias);
		for (const dir of [baseDir, alias]) {
			const res = await runSpec(
				["review", "specs/rooms.yaml", "--base-dir", dir, "--bindings", "specs/rooms.bindings.yaml", "--path", propDir],
				{ cwd: propDir },
			);
			expect(res.exitCode).toBe(0);
			expect(Bun.stripANSI(res.stdout)).toContain("[removed-symbol] src/untyped-caller.ts:forwardReschedule");
		}
	});
});

describe("change review — paths through symbolic links", () => {
	const spec = "specs/rooms.yaml";
	const bindings = "specs/rooms.bindings.yaml";

	function createLinkedRepo() {
		const real = createProjectDir("link-repo", BASELINE_FILES);
		runGit(real, ["init", "-q"]);
		runGit(real, ["add", "-A"]);
		runGit(real, ["commit", "-q", "-m", "base"]);
		const link = `${real}-link`;
		symlinkSync(real, link);
		const specsLink = `${real}-specs-link`;
		symlinkSync(join(real, "specs"), specsLink);
		return { real, link, specsLink };
	}

	async function review(cwd: string, specArg: string, bindingsArg: string, rest: string[]) {
		const res = await runSpec(["review", specArg, "--bindings", bindingsArg, ...rest], { cwd }).catch(
			(error: Error) => ({ exitCode: 1, stdout: "", stderr: error.message }),
		);
		const text = Bun.stripANSI(res.stdout + res.stderr);
		return { exitCode: res.exitCode, text };
	}

	for (const mode of ["--base", "--base-dir"] as const) {
		test(`CLI spec review ${mode} gives the same report through a link`, async () => {
			const { real, link, specsLink } = createLinkedRepo();
			const baseline = mode === "--base" ? "HEAD" : createProjectDir("link-base", BASELINE_FILES);
			// A changed rule and binding show whether the baseline files were really read.
			writeFileSync(join(real, spec), BASELINE_SPEC.replace("gapMinutes: 14", "gapMinutes: 13"));
			writeFileSync(join(real, bindings), BASELINE_BINDINGS.replace("uniqueRescheduleSlot", "missing"));
			// --base indexes its own extraction; directories only use an index they already have.
			for (const dir of mode === "--base" ? [real] : [real, baseline]) {
				const project = Project.open(dir, { create: true });
				await project.sync();
				project.close();
			}
			const run = async (specArg: string, bindingsArg: string, path: string) => {
				const res = await review(real, specArg, bindingsArg, [mode, baseline, "--path", path]);
				// The report names its inputs as they were typed.
				const text = res.text.replaceAll(link, real).replaceAll(specsLink, join(real, "specs"));
				return { exitCode: res.exitCode, text };
			};
			const plain = await run(join(real, spec), join(real, bindings), real);
			expect(plain.exitCode).toBe(0);
			expect(plain.text).toContain("uniqueRescheduleSlot");

			expect(await run(join(real, spec), join(real, bindings), link)).toEqual(plain);
			expect(await run(join(link, spec), join(link, bindings), real)).toEqual(plain);
			expect(await run(join(specsLink, "rooms.yaml"), join(specsLink, "rooms.bindings.yaml"), real)).toEqual(plain);
		});

		test(`CLI spec review ${mode} refuses files that a link takes outside the project`, async () => {
			const { real, link } = createLinkedRepo();
			const baseline = mode === "--base" ? "HEAD" : createProjectDir("escape-base", BASELINE_FILES);
			const outside = createProjectDir("escape-outside", BASELINE_FILES);
			symlinkSync(join(outside, "specs"), join(real, "linked"));

			for (const path of [real, link]) {
				for (const [specArg, bindingsArg] of [
					["linked/rooms.yaml", bindings],
					[spec, "linked/rooms.bindings.yaml"],
					[join(outside, spec), bindings],
					[spec, join(outside, bindings)],
				] as const) {
					const res = await review(real, specArg, bindingsArg, [mode, baseline, "--path", path]);
					expect(res.text).toContain("is outside the project");
					expect(res.exitCode).toBe(1);
				}
			}
		});
	}

	test("CLI spec review --base-dir refuses a baseline file that a link takes outside the baseline", async () => {
		const real = createProjectDir("base-escape-prop", BASELINE_FILES);
		const outside = createProjectDir("base-escape-outside", BASELINE_FILES);
		for (const rel of [spec, bindings]) {
			const baseDir = createProjectDir("base-escape-base", BASELINE_FILES);
			rmSync(join(baseDir, rel));
			symlinkSync(join(outside, rel), join(baseDir, rel));
			const res = await review(real, spec, bindings, ["--base-dir", baseDir]);
			expect(res.text).toContain("is outside the baseline directory");
			expect(res.exitCode).toBe(1);
		}
	});

	test("CLI spec review names a project or baseline path that is not a directory", async () => {
		const { real } = createLinkedRepo();
		const missing = `${real}-missing`;
		for (const [rest, message] of [
			[["--base", "HEAD", "--path", missing], `--path "${missing}" is not a directory`],
			[["--base", "HEAD", "--path", join(real, spec)], `--path "${join(real, spec)}" is not a directory`],
			[["--base-dir", missing, "--base-spec", spec], `--base-dir "${missing}" is not a directory`],
		] as const) {
			const res = await review(real, spec, bindings, [...rest]);
			expect(res.text).toContain(message);
			expect(res.exitCode).toBe(1);
		}
	});
});

describe("change review — project in a subdirectory of the repository", () => {
	for (const project of ["", "packages/app"]) {
		test(`lists changed files by their name in the project (${project || "repository root"})`, () => {
			const repo = createProjectDir("names-repo", {});
			const root = join(repo, project);
			for (const [rel, content] of Object.entries({
				"src/reunión.ts": "export const a = 1;\n",
				"src/two words.ts": "export const b = 2;\n",
				"src/before.ts": "export const renamed = 'same content on both sides';\n",
			})) {
				mkdirSync(dirname(join(root, rel)), { recursive: true });
				writeFileSync(join(root, rel), content);
			}
			runGit(repo, ["init", "-q"]);
			runGit(repo, ["add", "-A"]);
			runGit(repo, ["commit", "-q", "-m", "base"]);

			writeFileSync(join(root, "src/reunión.ts"), "export const a = 10;\n");
			writeFileSync(join(root, "src/two words.ts"), "export const b = 20;\n");
			runGit(root, ["mv", "src/before.ts", "src/después.ts"]);
			writeFileSync(join(root, "src/nueva sala.ts"), "export const c = 3;\n");
			writeFileSync(join(root, "src/año.ts"), "export const d = 4;\n");
			if (project) writeFileSync(join(repo, "outside.ts"), "export const e = 5;\n");

			// The moved file counts under both names: whoever still uses the old one is affected.
			expect(listGitChangedFiles(root, "HEAD")).toEqual(
				[
					"src/año.ts",
					"src/before.ts",
					"src/después.ts",
					"src/nueva sala.ts",
					"src/reunión.ts",
					"src/two words.ts",
				].sort(),
			);
		});
	}

	test("reads names with outer spaces, and a ref named like a file", () => {
		const repo = createProjectDir("odd-names-repo", {
			" spaced.yaml": "spaced\n",
			"spaced.yaml": "other\n",
			main: "file\n",
		});
		runGit(repo, ["init", "-q", "-b", "main"]);
		runGit(repo, ["add", "-A"]);
		runGit(repo, ["commit", "-q", "-m", "base"]);
		writeFileSync(join(repo, " spaced.yaml"), "changed\n");

		expect(readGitFileAtRef(repo, "main", " spaced.yaml")).toEqual({ path: " spaced.yaml", content: "spaced\n" });
		expect(listGitChangedFiles(repo, "main")).toEqual([" spaced.yaml"]);
		expect(() => listGitChangedFiles(repo, "--cached")).toThrow("--cached");
	});

	test("CLI spec review never resolves bindings in an index above the project", async () => {
		const repo = createProjectDir("root-index-repo", BASELINE_FILES);
		const root = join(repo, "packages/app");
		for (const [rel, content] of Object.entries(BASELINE_FILES)) {
			mkdirSync(dirname(join(root, rel)), { recursive: true });
			writeFileSync(join(root, rel), content);
		}
		runGit(repo, ["init", "-q"]);
		runGit(repo, ["add", "-A"]);
		runGit(repo, ["commit", "-q", "-m", "base"]);
		// The project loses both bound symbols. The same path at the root still has them.
		writeFileSync(join(root, "src/booking.ts"), "export const empty = true;\n");
		const index = Project.open(repo, { create: true });
		await index.sync();
		index.close();

		const args = ["review", "specs/rooms.yaml", "--bindings", "specs/rooms.bindings.yaml", "--base", "HEAD"];
		const out = Bun.stripANSI((await runSpec(args, { cwd: root })).stdout);
		expect(out).toContain("CODE NOT CHECKED (no project index)");
		expect(out).toContain("bindings & scope: broken bindings not computed");
		expect(out).toContain("[unresolved-binding] src/booking.ts:createBooking");
		expect(out).toContain("run `astrograph init` in the project directory");
	});

	test("CLI spec review --base reads the baseline of the project, not of the repository root", async () => {
		const spec = "specs/sala de reunión.yaml";
		const bindings = "specs/sala de reunión.bindings.yaml";
		// The same names at the repository root must not be taken for the project's baseline.
		const repo = createProjectDir("mono-repo", {
			[spec]: BASELINE_SPEC.replace("gapMinutes: 14", "gapMinutes: 1"),
			[bindings]: BASELINE_BINDINGS.replace("uniqueRescheduleSlot", "elsewhere"),
		});
		const root = join(repo, "packages/app");
		for (const [rel, content] of Object.entries({
			...BASELINE_FILES,
			[spec]: BASELINE_SPEC,
			[bindings]: BASELINE_BINDINGS,
		})) {
			mkdirSync(dirname(join(root, rel)), { recursive: true });
			writeFileSync(join(root, rel), content);
		}
		runGit(repo, ["init", "-q"]);
		runGit(repo, ["add", "-A"]);
		runGit(repo, ["commit", "-q", "-m", "base"]);
		renameSync(join(root, "src/untyped-caller.ts"), join(root, "src/llamada sin tipo.ts"));
		const index = Project.open(root, { create: true });
		await index.sync();
		index.close();

		const res = await runSpec(["review", spec, "--bindings", bindings, "--base", "HEAD"], { cwd: root });

		expect(res.stderr).toBe("");
		expect(res.exitCode).toBe(0);
		const out = Bun.stripANSI(res.stdout);
		// The project's spec and bindings did not change; the renamed caller did.
		expect(out).toContain("spec drift: 0 changed");
		expect(out).toContain("bindings & scope: 0 broken · 0 removed");
		expect(out).toContain("[removed-symbol] src/untyped-caller.ts:forwardReschedule");
	});
});

describe("change review — a spec that the baseline does not have", () => {
	const spec = "specs/rooms.yaml";
	const bindings = "specs/rooms.bindings.yaml";
	const { [spec]: _spec, [bindings]: _bindings, ...codeOnly } = BASELINE_FILES;
	const args = ["review", spec, "--bindings", bindings];

	function write(dir: string, files: Record<string, string>) {
		for (const [rel, content] of Object.entries(files)) {
			mkdirSync(dirname(join(dir, rel)), { recursive: true });
			writeFileSync(join(dir, rel), content);
		}
	}

	/** A project whose baseline is `baseFiles` and whose working tree also has the spec and bindings. */
	async function createNewSpec(mode: "--base" | "--base-dir", baseFiles: Record<string, string>, project = "") {
		const repo = createProjectDir("new-spec", {});
		const root = join(repo, project);
		write(root, baseFiles);
		runGit(repo, ["init", "-q", "-b", "main"]);
		runGit(repo, ["add", "-A"]);
		runGit(repo, ["commit", "-q", "--allow-empty", "-m", "base"]);
		const baseline = mode === "--base" ? "main" : createProjectDir("new-spec-base", baseFiles);
		write(root, BASELINE_FILES);
		for (const dir of mode === "--base" ? [root] : [root, baseline]) {
			const index = Project.open(dir, { create: true });
			await index.sync();
			index.close();
		}
		return { repo, root, baseline };
	}

	async function run(cwd: string, argv: string[]) {
		const res = await runSpec(argv, { cwd }).catch((error: Error) => {
			// Anything else would reach the user as a stack trace.
			expect(["CliError", "ReviewBaselineError"]).toContain(error.name);
			return { exitCode: 1, stdout: "", stderr: error.message };
		});
		return { exitCode: res.exitCode, out: Bun.stripANSI(res.stdout), err: Bun.stripANSI(res.stderr) };
	}

	function writeEvidence(root: string, overrides?: Record<string, unknown>): string {
		const file = join(root, ".astrograph/observations.json");
		const evidence = makePassingEvidence(BASELINE_SPEC, computeSourceRevision(root).revision, overrides);
		writeFileSync(file, JSON.stringify(evidence));
		return file;
	}

	for (const mode of ["--base", "--base-dir"] as const) {
		test(`CLI spec review ${mode} reports every case as new and none as approved`, async () => {
			const { root, baseline } = await createNewSpec(mode, codeOnly);
			const res = await run(root, [...args, mode, baseline, "--evidence", writeEvidence(root)]);

			expect(res.err).toBe("");
			expect(res.exitCode).toBe(0);
			expect(res.out.split("\n").slice(0, 3)).toEqual([
				`Change review: ${baseline} → working-tree — NO APPROVED BASELINE, 4 new cases`,
				`  no spec at ${baseline}:${spec}: every rule and case below is proposed, none is approved. If the spec is not new, check that path.`,
				"  baseline bindings: none, every binding is new",
			]);
			expect(res.out).not.toContain("NO DRIFT DETECTED");
			expect(res.out).toContain("4 passing on proposed expectations");
			expect(res.out).toContain("rule rooms.turnover — Minimum 15-minute room turnover [added]");
			expect(res.out).toContain(`proposed source: ${spec}:8`);
			expect(res.out.match(/\[passing on a proposed expectation\] .* \(new\)/g)).toHaveLength(4);
			expect(res.out).not.toContain("[passing]");
			expect(res.out).not.toContain("decision source");
		});

		test(`CLI spec review ${mode} still reports problems and planned cases of a new spec`, async () => {
			const { root, baseline } = await createNewSpec(mode, codeOnly);
			const wrong = { "rooms.turnover|rooms.create|14 minutes rejected": { allowed: true } };
			const evidence = writeEvidence(root, wrong);
			const failing = await run(root, [...args, mode, baseline, "--evidence", evidence, "--max-tokens", "100"]);
			// The first lines survive any budget.
			expect(failing.out).toStartWith(
				`Change review: ${baseline} → working-tree — NO APPROVED BASELINE, 4 new cases (1 warning)\n  no spec at ${baseline}:${spec}:`,
			);
			const unbound = await run(root, ["review", spec, mode, baseline]);
			expect(unbound.out).toContain("NO APPROVED BASELINE, 4 new cases\n");
			expect(unbound.out).toContain("[planned] 14 minutes rejected (new)");
			expect(unbound.out).not.toContain("baseline bindings");
		});

		test(`CLI spec review ${mode} uses baseline bindings that have no spec`, async () => {
			const { root, baseline } = await createNewSpec(mode, { ...codeOnly, [bindings]: BASELINE_BINDINGS });
			writeFileSync(join(root, bindings), BASELINE_BINDINGS.split("  - operation: rooms.reschedule")[0] as string);
			writeFileSync(join(root, "src/booking.ts"), "export function createBooking() {}\n");
			const res = await run(root, [...args, mode, baseline]);

			expect(res.exitCode).toBe(0);
			expect(res.out).toContain("NO APPROVED BASELINE, 4 new cases");
			expect(res.out).toContain(`  baseline bindings: ${baseline}:${bindings}, without a spec`);
			expect(res.out).toContain(
				"[removed-binding] previously bound to: src/booking.ts:BookingService.uniqueRescheduleSlot",
			);
			expect(res.out).toContain("[was bound: rooms.reschedule]");
		});

		test(`CLI spec review ${mode} never takes an invalid baseline for a new spec`, async () => {
			const { root, baseline } = await createNewSpec(mode, { ...codeOnly, [spec]: "version: 1\nrules: nope\n" });
			const res = await run(root, [...args, mode, baseline]);
			expect(res.exitCode).toBe(1);
			expect(res.out).toBe("");
			expect(res.err).toContain(`${baseline}:${spec}`);
		});

		test(`CLI spec review ${mode} finds no baseline through a link to the project`, async () => {
			const { root, baseline } = await createNewSpec(mode, codeOnly);
			const link = `${root}-link`;
			symlinkSync(root, link);
			const plain = await run(root, [...args, mode, baseline, "--path", root]);
			const linked = await run(root, [...args, mode, baseline, "--path", link]);
			expect(plain.out).toContain("NO APPROVED BASELINE, 4 new cases");
			expect(linked.out.replaceAll(link, root)).toBe(plain.out);
		});
	}

	test("CLI spec review --base looks in the project, not at the repository root", async () => {
		for (const baseFiles of [codeOnly, {}]) {
			const { repo, root } = await createNewSpec("--base", baseFiles, "packages/app");
			mkdirSync(join(repo, "specs"));
			writeFileSync(join(repo, spec), BASELINE_SPEC);
			runGit(repo, ["add", "specs"]);
			runGit(repo, ["commit", "-q", "-m", "same name at the root"]);
			const res = await run(root, [...args, "--base", "main"]);
			expect(res.err).toBe("");
			expect(res.out).toContain("NO APPROVED BASELINE, 4 new cases");
			expect(res.out).toContain(`no spec at main:packages/app/${spec}:`);
		}
	});

	test("CLI spec review reports a baseline that is not there as an error", async () => {
		const { root } = await createNewSpec("--base", codeOnly);
		const missing = join(root, "missing");
		const plain = createProjectDir("no-git", BASELINE_FILES);
		for (const [cwd, rest, message] of [
			[root, ["--base", "nope"], 'invalid git baseline ref "nope"'],
			[root, ["--base", "main:src"], 'invalid git baseline ref "main:src"'],
			[plain, ["--base", "main"], 'invalid git baseline ref "main"'],
			[root, ["--base-dir", missing], `--base-dir "${missing}" is not a directory`],
			[root, ["--base", "main", "--base-spec", missing], "cannot read file"],
		] as const) {
			const res = await run(cwd, [...args, ...rest]);
			expect(res.err).toContain(message);
			expect(res.exitCode).toBe(1);
		}
	});

	test("CLI spec review --base stops when Git has the spec but cannot read it", async () => {
		for (const rel of [spec, bindings]) {
			const { root } = await createNewSpec("--base", BASELINE_FILES);
			const blob = runGit(root, ["rev-parse", `main:${rel}`]);
			rmSync(join(root, ".git/objects", blob.slice(0, 2), blob.slice(2)));
			const res = await run(root, [...args, "--base", "main"]);
			expect(res.err).toContain(`cannot read "main:${rel}"`);
			expect(res.exitCode).toBe(1);
		}
		const { root } = await createNewSpec("--base", BASELINE_FILES);
		const tree = runGit(root, ["rev-parse", "main:specs"]);
		rmSync(join(root, ".git/objects", tree.slice(0, 2), tree.slice(2)));
		const res = await run(root, [...args, "--base", "main"]);
		expect(res.err).toContain(`cannot read "main:${spec}"`);
		expect(res.exitCode).toBe(1);
	});

	test("CLI spec review --base stops when a folder on the way is a link in the baseline", async () => {
		const { root } = await createNewSpec("--base", codeOnly);
		renameSync(join(root, "specs"), join(root, "docs"));
		symlinkSync("docs", join(root, "specs"));
		runGit(root, ["add", "-A"]);
		runGit(root, ["commit", "-q", "-m", "linked folder"]);
		const linked = await run(root, [...args, "--base", "main"]);
		expect(linked.err).toContain(`cannot read "main:${spec}": "specs" is a symbolic link there, not a folder`);
		expect(linked.exitCode).toBe(1);
		const direct = ["review", "docs/rooms.yaml", "--bindings", "docs/rooms.bindings.yaml", "--base", "main"];
		expect((await run(root, direct)).out).toContain("spec drift: 0 changed · 0 removed baseline · 0 added");
	});

	test("CLI spec review --base-dir stops when the baseline has the spec but it cannot be read", async () => {
		const breakSpec: ((dir: string) => void)[] = [
			(dir) => symlinkSync("gone.yaml", join(dir, spec)),
			(dir) => mkdirSync(join(dir, spec)),
			(dir) => {
				rmSync(join(dir, "specs"), { recursive: true });
				symlinkSync("gone", join(dir, "specs"));
			},
			(dir) => {
				rmSync(join(dir, "specs"), { recursive: true });
				writeFileSync(join(dir, "specs"), "a file\n");
			},
		];
		for (const apply of breakSpec) {
			const { root, baseline } = await createNewSpec("--base-dir", { ...codeOnly, "specs/other.md": "" });
			apply(baseline);
			const res = await run(root, [...args, "--base-dir", baseline]);
			expect(res.out).toBe("");
			expect(res.err).toContain(`${baseline}:${spec}`);
			expect(res.exitCode).toBe(1);
		}
		const { root, baseline } = await createNewSpec("--base-dir", { ...codeOnly, "specs/other.md": "" });
		symlinkSync("gone.yaml", join(baseline, bindings));
		const res = await run(root, [...args, "--base-dir", baseline]);
		expect(res.err).toContain(`${baseline}:${bindings}`);
		expect(res.exitCode).toBe(1);
	});

	const git = (dir: string, ...argv: string[]) => runGit(dir, argv);
	const commit = (dir: string) => {
		git(dir, "add", "-A");
		git(dir, "commit", "-q", "--allow-empty", "-m", "change");
	};

	for (const [at, kind] of [
		["packages/app", "a symbolic link"],
		["packages", "a symbolic link"],
		["packages/app", "a submodule"],
	] as const) {
		test(`CLI spec review --base stops when ${at} was ${kind} in the baseline`, async () => {
			const repo = createProjectDir("was-link", {});
			git(repo, "init", "-q", "-b", "main");
			write(join(repo, at === "packages" ? "real/app" : "real"), BASELINE_FILES);
			commit(repo);
			mkdirSync(dirname(join(repo, at)), { recursive: true });
			if (kind === "a submodule") {
				git(repo, "update-index", "--add", "--cacheinfo", `160000,${git(repo, "rev-parse", "HEAD")},${at}`);
				git(repo, "commit", "-q", "-m", "submodule");
			} else {
				symlinkSync(at === "packages" ? "real" : "../real", join(repo, at));
				commit(repo);
				rmSync(join(repo, at));
			}
			const root = join(repo, "packages/app");
			write(root, BASELINE_FILES);
			const res = await run(root, [...args, "--base", "main"]);
			expect(res.err).toContain(`cannot read "main:packages/app/${spec}": "${at}" is ${kind} there, not a folder`);
			expect(res.exitCode).toBe(1);
		});
	}

	test("CLI spec review --base takes names with [ ] * ? literally", async () => {
		const { root } = await createNewSpec("--base", { ...codeOnly, "specs/routes/i.yaml": BASELINE_SPEC });
		for (const name of ["specs/routes/[id].yaml", "specs/routes/*.yaml", "specs/routes/?.yaml", "specs/[id]/a.yaml"]) {
			const names = ["review", name, "--bindings", name.replace(".yaml", ".bindings.yaml"), "--base"];
			write(root, { [name]: BASELINE_SPEC, [names[3] as string]: BASELINE_BINDINGS });
			const added = await run(root, [...names, "main"]);
			expect(added.out).toContain("NO APPROVED BASELINE, 4 new cases");
			expect(added.out).toContain(`no spec at main:${name}:`);
			expect(added.out).toContain("baseline bindings: none");
			expect((await run(root, [...names, "nope"])).err).toContain('invalid git baseline ref "nope"');
		}
		git(root, "checkout", "-q", "-b", "with-specs");
		commit(root);
		write(root, { "specs/routes/[id].yaml": BASELINE_SPEC.replace("gapMinutes: 14", "gapMinutes: 13") });
		const changed = await run(root, ["review", "specs/routes/[id].yaml", "--base", "with-specs"]);
		expect(changed.out).toContain("spec drift: 2 changed");
	});

	test("CLI spec review looks for the name that is on disk", async () => {
		const upper = { "specs/Rooms.yaml": BASELINE_SPEC, "specs/Rooms.bindings.yaml": BASELINE_BINDINGS };
		const repo = createProjectDir("letter-case", { ...codeOnly, ...upper });
		const baseDir = createProjectDir("letter-case-base", { ...codeOnly, ...upper });
		git(repo, "init", "-q", "-b", "main");
		commit(repo);
		const ignoresCase = existsSync(join(repo, spec));
		for (const baseline of [
			["--base", "main"],
			["--base-dir", baseDir],
		]) {
			const res = await run(repo, [...args, ...baseline]);
			if (ignoresCase) expect(res.out).toContain("spec drift: 0 changed · 0 removed baseline · 0 added");
			else expect(res.err).toContain("cannot read file");
		}
	});

	test("CLI spec review never takes a name that differs in letter case for a new one", async () => {
		const { root } = await createNewSpec("--base", { ...codeOnly, "SPECS/rooms.yaml": BASELINE_SPEC });
		const ignoresCase = !readdirSync(root).includes("specs");
		// A disk that ignores case keeps one folder; give it the new name.
		if (ignoresCase) renameSync(join(root, "SPECS"), join(root, "specs"));
		const res = await run(root, [...args, "--base", "main"]);
		if (ignoresCase) expect(res.out).toContain("spec drift: 0 changed · 0 removed baseline · 0 added");
		else expect(res.err).toContain(`cannot read "main:${spec}": the name there is "SPECS", not "specs"`);
	});

	test("CLI spec review finds an accented name in either Unicode form", async () => {
		const nfc = "specs/reuni\u00f3n.yaml";
		const nfd = nfc.normalize("NFD");
		for (const [inBaseline, onDisk] of [
			[nfc, nfd],
			[nfd, nfc],
		] as const) {
			const repo = createProjectDir("unicode", { ...codeOnly, [inBaseline]: BASELINE_SPEC });
			const baseDir = createProjectDir("unicode-base", { ...codeOnly, [inBaseline]: BASELINE_SPEC });
			git(repo, "init", "-q", "-b", "main");
			git(repo, "config", "core.precomposeunicode", "false");
			commit(repo);
			rmSync(join(repo, inBaseline));
			write(repo, { [onDisk]: BASELINE_SPEC });
			for (const typed of existsSync(join(repo, inBaseline)) ? [nfc, nfd] : [onDisk]) {
				for (const baseline of [
					["--base", "main"],
					["--base-dir", baseDir],
				]) {
					const res = await run(repo, ["review", typed, ...baseline]);
					expect(res.out).toContain("spec drift: 0 changed · 0 removed baseline · 0 added");
				}
			}
		}
	});

	test("CLI spec review refuses to choose between baseline names that the disk takes for one", async () => {
		const nfc = "specs/reuni\u00f3n.yaml";
		const nfd = nfc.normalize("NFD");
		// What is typed, the names that collide and the files of the baseline.
		const cases: [string, [string, string], string[]][] = [
			["specs/rooms.yaml", ["specs/ROOMS.yaml", "specs/Rooms.yaml"], ["specs/ROOMS.yaml", "specs/Rooms.yaml"]],
			["specs/rooms.yaml", ["specs", "Specs"], ["specs/readme.md", "Specs/rooms.yaml"]],
			["specs/rooms.yaml", ["SPECS", "Specs"], ["SPECS/readme.md", "Specs/rooms.yaml"]],
			[nfc, [nfc, nfd], [nfc, nfd]],
			[nfd, [nfd, nfc], [nfc, nfd]],
		];
		for (const [typed, [first, second], files] of cases) {
			const repo = createProjectDir("twins", { ...codeOnly, [typed]: BASELINE_SPEC });
			git(repo, "init", "-q", "-b", "main");
			git(repo, "config", "core.ignorecase", "false");
			git(repo, "config", "core.precomposeunicode", "false");
			const blob = git(repo, "hash-object", "-w", typed).trim();
			for (const file of files) git(repo, "update-index", "--add", "--cacheinfo", `100644,${blob},${file}`);
			git(repo, "commit", "-q", "-m", "baseline");

			const res = await run(repo, ["review", typed, "--base", "main"]);
			// A disk that tells the names apart has the exact one, and then there is no doubt.
			const isExact = typed === first || typed.startsWith(`${first}/`);
			if (isExact && !existsSync(join(repo, second))) expect(res.exitCode).toBe(0);
			else expect(res.err).toContain("differ only in letter case or accents");
		}
	});

	test("CLI spec review --base-dir does not look through a link that leaves the baseline", async () => {
		const { root, baseline } = await createNewSpec("--base-dir", codeOnly);
		symlinkSync(createProjectDir("elsewhere", { "readme.md": "" }), join(baseline, "specs"));
		const res = await run(root, [...args, "--base-dir", baseline]);
		expect(res.err).toContain("leads outside the baseline directory");
		expect(res.out).toBe("");
	});

	for (const mode of ["--base", "--base-dir"] as const) {
		test(`CLI spec review ${mode} finds the baseline when the change adds a link to it`, async () => {
			const { root, baseline } = await createNewSpec(mode, { ...codeOnly, "docs/rooms.yaml": BASELINE_SPEC });
			rmSync(join(root, "specs"), { recursive: true });
			symlinkSync("docs", join(root, "specs"));
			const res = await run(root, ["review", spec, mode, baseline]);
			expect(res.out).toContain("spec drift: 0 changed · 0 removed baseline · 0 added");
		});
	}

	test("CLI spec review --base says what a baseline that is not a file is", async () => {
		for (const rel of [spec, bindings]) {
			const { root } = await createNewSpec("--base", BASELINE_FILES);
			rmSync(join(root, rel));
			symlinkSync("../NOTES.md", join(root, rel));
			commit(root);
			git(root, "tag", "link");
			rmSync(join(root, rel));
			write(root, { [`${rel}/file.md`]: "" });
			commit(root);
			git(root, "tag", "folder");
			rmSync(join(root, rel), { recursive: true });
			write(root, BASELINE_FILES);
			const link = await run(root, [...args, "--base", "link"]);
			expect(link.err).toContain(`cannot read "link:${rel}": "${rel}" is a symbolic link there, not a file`);
			const folder = await run(root, [...args, "--base", "folder"]);
			expect(folder.err).toContain(`cannot read "folder:${rel}": "${rel}" is a folder there, not a file`);
			expect([link.exitCode, folder.exitCode]).toEqual([1, 1]);
		}
	});

	test("CLI spec review accepts a ref that starts with a dash, and prints Git errors without a stack trace", async () => {
		const { root } = await createNewSpec("--base", codeOnly);
		git(root, "update-ref", "refs/heads/-odd", "main");
		expect((await run(root, [...args, "--base=-odd"])).out).toContain("no spec at -odd:");
		const bin = join(import.meta.dir, "../src/bin.ts");
		for (const rest of [
			["--base", "nope"],
			["--base", "nope", "--base-spec", spec, "--base-bindings", bindings],
			["--base", "nope", "--base-spec", spec, "--base-bindings", bindings, "--changed", "src/booking.ts"],
		]) {
			const res = Bun.spawnSync(["bun", bin, "spec", ...args, ...rest], { cwd: root, stderr: "pipe" });
			const err = Bun.stripANSI(res.stderr.toString());
			expect(err).toStartWith("error: ");
			expect(err).toContain('"nope"');
			expect(err).not.toMatch(/^\s+at /m);
			expect(res.exitCode).toBe(1);
		}
	});

	test.skipIf(process.getuid?.() === 0)("CLI spec review --base-dir reports a folder it may not read", async () => {
		for (const mode of [0o000, 0o400]) {
			const { root, baseline } = await createNewSpec("--base-dir", BASELINE_FILES);
			chmodSync(join(baseline, "specs"), mode);
			const res = await run(root, [...args, "--base-dir", baseline]);
			chmodSync(join(baseline, "specs"), 0o700);
			expect(res.err).toContain(`cannot read "${baseline}:${spec}": `);
			expect(res.exitCode).toBe(1);
		}
	});
});

describe("change review — without an index", () => {
	const spec = "specs/rooms.yaml";
	const bindings = "specs/rooms.bindings.yaml";
	const noProjectIndex =
		"impact: not computed, the project has no index; run `astrograph init` in the project directory";
	const full = "impact: 1 unchanged caller(s) · 0 candidate test(s) · 1 removed baseline symbol(s)";
	const base: Record<string, string> = {
		[spec]: BASELINE_SPEC,
		"src/booking.ts": "export function create() {}\nexport function keep() {}\n",
		"src/use.ts": 'import { create } from "./booking";\nexport function use() {\n\tcreate();\n}\n',
	};

	async function index(dir: string) {
		const project = Project.open(dir, { create: true });
		await project.sync();
		project.close();
	}

	/** The change deletes `create`, which `use` still calls. */
	function createChange(files: Record<string, string> = base) {
		const repo = createProjectDir("no-index", {});
		const root = join(repo, "packages/app");
		const baseDir = createProjectDir("no-index-base", files);
		for (const [rel, content] of Object.entries(files)) {
			mkdirSync(dirname(join(root, rel)), { recursive: true });
			writeFileSync(join(root, rel), content);
		}
		runGit(repo, ["init", "-q", "-b", "main"]);
		runGit(repo, ["add", "-A"]);
		runGit(repo, ["commit", "-q", "-m", "base"]);
		writeFileSync(join(root, "src/booking.ts"), "export function keep() {}\n");
		return { repo, root, baseDir };
	}

	async function review(root: string, ...rest: string[]) {
		const res = await runSpec(["review", spec, ...rest], { cwd: root });
		expect(res.exitCode).toBe(0);
		expect(res.stderr).toBe("");
		const out = Bun.stripANSI(res.stdout);
		return { out, first: out.split("\n")[0]?.split(" — ")[1] };
	}

	test("CLI spec review counts impact only with an index of the project itself", async () => {
		const { repo, root } = createChange();
		const none = await review(root, "--base", "main");
		expect(none.first).toBe("CODE NOT CHECKED (no project index), no drift in what was checked");
		expect(none.out).toContain(noProjectIndex);
		expect(none.out).toContain("bindings & scope: 0 broken · 0 removed · unmapped entries not computed");
		expect(none.out).not.toMatch(/\d+ (unchanged caller|candidate test|removed baseline symbol|unmapped)/);
		// The rest of the report is still there.
		expect(none.out).toContain("spec drift: 0 changed · 0 removed baseline · 0 added · 4 planned");
		expect(none.out).toContain("[planned] 14 minutes rejected");

		await index(repo);
		expect(await review(root, "--base", "main")).toEqual(none);

		await index(root);
		const indexed = await review(root, "--base", "main");
		expect(indexed.first).toBe("DRIFT DETECTED (1 warning)");
		expect(indexed.out).toContain(full);
		expect(indexed.out).not.toContain("NOT CHECKED");
	});

	test("CLI spec review says that code was not checked beside every other verdict", async () => {
		const { root } = createChange();
		writeFileSync(join(root, spec), BASELINE_SPEC.replace("gapMinutes: 14", "gapMinutes: 13"));
		expect((await review(root, "--base", "main")).first).toBe(
			"DRIFT DETECTED (2 warnings), CODE NOT CHECKED (no project index)",
		);
		const { [spec]: _spec, ...codeOnly } = base;
		const added = createChange(codeOnly).root;
		mkdirSync(join(added, "specs"));
		writeFileSync(join(added, spec), BASELINE_SPEC);
		expect((await review(added, "--base", "main")).first).toBe(
			"NO APPROVED BASELINE, 4 new cases, CODE NOT CHECKED (no project index)",
		);
	});

	test("CLI spec review does not call bindings broken when it could not resolve them", async () => {
		const { root } = createChange({ ...BASELINE_FILES, ...base, [bindings]: BASELINE_BINDINGS });
		const { out, first } = await review(root, "--base", "main", "--bindings", bindings);
		expect(first).toBe("DRIFT DETECTED (4 warnings), CODE NOT CHECKED (no project index)"); // missing evidence
		expect(out).toContain("[unresolved-binding] src/booking.ts:createBooking — no project index available");
		expect(out).not.toContain("missing-binding");
	});

	test("CLI spec review --base-dir says what needs an index of the baseline", async () => {
		const { root, baseDir } = createChange();
		await index(root);
		const without = await review(root, "--base-dir", baseDir, "--scope", "src");
		expect(without.first).toBe("DRIFT DETECTED (1 warning), REMOVED CODE NOT CHECKED (no baseline index)");
		expect(without.out).toContain(
			"impact: 0 unchanged caller(s) · 0 candidate test(s) · removed symbols and their callers not computed (needs --base, or an index in --base-dir)",
		);
		expect(without.out).toContain("1 unmapped entry(ies) in changed files");
		expect(without.out).toContain("Declared scope — unmapped entries in changed files, new or not");
		expect((await review(root, "--base-dir", baseDir)).first).toBe(
			"REMOVED CODE NOT CHECKED (no baseline index), no drift in what was checked",
		);

		await index(baseDir);
		const indexed = await review(root, "--base-dir", baseDir, "--scope", "src");
		expect(indexed.first).toBe("DRIFT DETECTED (1 warning)");
		expect(indexed.out).toContain(full);
		expect(indexed.out).toContain("0 unmapped entry(ies)\n");
	});

	test("CLI spec review with only --base-spec counts bound operations and says so", async () => {
		const files: Record<string, string> = {
			...BASELINE_FILES,
			[bindings]: BASELINE_BINDINGS.replace("uniqueRescheduleSlot", "missing"),
		};
		const { root, baseDir } = createChange(files);
		writeFileSync(join(root, "src/booking.ts"), files["src/booking.ts"] ?? "");
		await index(root);
		const args = ["--base-spec", join(baseDir, spec), "--bindings", bindings];
		const only = await review(root, ...args);
		// The 4 cases without evidence and the broken binding.
		expect(only.first).toBe(
			"DRIFT DETECTED (5 warnings), CHANGED AND REMOVED CODE NOT CHECKED (changed files unknown)",
		);
		const impact =
			"impact: bound operations only, 1 caller(s) of those with drift · 1 candidate test(s); pass --base or --base-dir for the rest";
		expect(only.out).toContain(impact);
		expect(only.out).toContain("bindings & scope: 1 broken · 0 removed · unmapped entries not computed");
		expect(only.out).toContain("src/api.ts:5 handleCreateRoute");
		const short = await review(root, ...args, "--max-tokens", "120");
		expect(short.out).toContain(impact);

		const changed = await review(root, ...args, "--changed", "src/booking.ts");
		// Also the method that lost its binding: it is an unmapped entry of the changed file.
		expect(changed.first).toBe("DRIFT DETECTED (6 warnings), REMOVED CODE NOT CHECKED (no baseline index)");
		expect(changed.out).toContain("not computed (needs --base, or an index in --base-dir)");
		expect(changed.out).not.toContain("astrograph init");
	});

	test("CLI spec review does not index the baseline when the project has no index", async () => {
		const { root, baseDir } = createChange(BASELINE_FILES);
		await index(baseDir);
		writeFileSync(join(root, bindings), BASELINE_BINDINGS.split("  - operation: rooms.reschedule")[0] as string);
		const open = spyOn(Project, "open");
		try {
			for (const baseline of [
				["--base", "main"],
				["--base-dir", baseDir],
			]) {
				const { out } = await review(root, ...baseline, "--bindings", bindings);
				expect(out).toContain("bindings & scope: broken bindings not computed · 1 removed");
				expect(out).toContain(
					"[removed-binding] previously bound to: src/booking.ts:BookingService.uniqueRescheduleSlot",
				);
				expect(out).toContain(noProjectIndex);
				expect(out).not.toContain("unchanged caller");
			}
			expect(open).not.toHaveBeenCalled();
			// Nothing else would notice a wrong ref here.
			const args = ["review", spec, "--base", "nope", "--base-spec", spec, "--changed", "src/booking.ts"];
			expect(runSpec(args, { cwd: root })).rejects.toThrow('invalid git baseline ref "nope"');
		} finally {
			open.mockRestore();
		}
	});

	test("reviewChange reports missing input even when the caller gives the baseline graph", async () => {
		const { root, baseDir } = createChange();
		writeFileSync(join(root, "src/added.ts"), "export function added() {}\n");
		await index(root);
		await index(baseDir);
		const [project, baseProject] = [Project.open(root), Project.open(baseDir)];
		try {
			const document = mustSpec(BASELINE_SPEC, spec).document;
			const bound = mustBindings(BASELINE_BINDINGS.replace("createBooking", "create"), bindings);
			const baseline = { spec: document, bindings: bound, graph: baseProject.graph };
			const proposed = { spec: document, sourceRevision: "tree:x" };
			expect(reviewChange({ baseline, proposed }).unchecked).toBe("no-project-index");
			const indexed = { ...proposed, graph: project.graph };
			const unknown = reviewChange({ baseline, proposed: indexed, declaredScope: ["src"] });
			expect(unknown.unchecked).toBe("no-changed-files");
			expect(unknown.removedSymbols).toEqual([]);
			expect(unknown.unmappedEntries).toEqual([]);
			expect(reviewChange({ baseline, proposed: indexed, changedFiles: [] }).unchecked).toBeUndefined();
			expect(reviewChange({ baseline: { spec: document }, proposed: indexed, changedFiles: [] }).unchecked).toBe(
				"no-baseline-index",
			);
		} finally {
			project.close();
			baseProject.close();
		}
	});
});

describe("change review — the index configuration of the project", () => {
	const spec = "specs/rooms.yaml";
	const files: Record<string, string> = {
		[spec]: BASELINE_SPEC,
		"src/gen/a.ts": "export function gen() {}\nexport function goneGen() {}\n",
		"src/b.ts": "export function kept() {}\nexport function gone() {}\n",
		"src/big.ts": `export function goneBig() {}\n// ${"x".repeat(600_000)}\n`,
	};

	/** Reviews a change that removes `goneGen`, `gone` and `goneBig`, and edits `gen`. */
	async function removedSymbols(options: {
		project?: string;
		config?: object | ((path: string) => void);
		committed?: object;
	}) {
		const repo = createProjectDir("config", {});
		const root = join(repo, options.project ?? "");
		const write = (rel: string, content: string) => {
			mkdirSync(dirname(join(root, rel)), { recursive: true });
			writeFileSync(join(root, rel), content);
		};
		const configFile = ".astrograph/config.json";
		for (const [rel, content] of Object.entries(files)) write(rel, content);
		if (options.committed) write(configFile, JSON.stringify(options.committed));
		runGit(repo, ["init", "-q", "-b", "main"]);
		runGit(repo, ["add", "-A"]);
		runGit(repo, ["commit", "-q", "-m", "base"]);
		rmSync(join(root, ".astrograph"), { recursive: true, force: true });
		mkdirSync(join(root, ".astrograph"));
		if (typeof options.config === "function") options.config(join(root, configFile));
		else if (options.config) write(configFile, JSON.stringify(options.config));
		write("src/gen/a.ts", "export function gen() {\n\treturn 1;\n}\n");
		write("src/b.ts", "export function kept() {}\n");
		write("src/big.ts", (files["src/big.ts"] ?? "").replace("goneBig", "stays"));

		const res = await runSpec(["review", spec, "--base", "main"], { cwd: root });
		expect(res.exitCode).toBe(0);
		const out = Bun.stripANSI(res.stdout);
		const removed = [...out.matchAll(/\[removed-symbol\] [^:]+:(\S+)/g)].map((m) => m[1]);
		return { out, removed };
	}

	for (const project of ["", "packages/app"]) {
		const where = project || "repository root";
		test(`CLI spec review --base excludes the same code on both sides (${where})`, async () => {
			expect((await removedSymbols({ project })).removed).toEqual(["gone", "goneGen"]);
			expect((await removedSymbols({ project, config: { exclude: ["src/gen/**"] } })).removed).toEqual(["gone"]);
			const all = await removedSymbols({ project, config: { exclude: ["/src/"] } });
			expect(all.out).toContain("NO DRIFT DETECTED");
			expect(all.out).toContain("0 removed baseline symbol(s)");
		});

		test(`CLI spec review --base uses the maxFileSize of the project on both sides (${where})`, async () => {
			const larger = await removedSymbols({ project, config: { maxFileSize: 700_000 } });
			expect(larger.removed).toEqual(["gone", "goneBig", "goneGen"]);
			const smaller = await removedSymbols({ project, config: { maxFileSize: 10 } });
			expect(smaller.removed).toEqual([]);
		});
	}

	test("CLI spec review --base ignores the configuration committed in the baseline", async () => {
		const committed = { exclude: ["src/b.ts"], maxFileSize: 700_000 };
		expect((await removedSymbols({ committed, config: { exclude: ["src/gen/**"] } })).removed).toEqual(["gone"]);
		expect((await removedSymbols({ committed })).removed).toEqual(["gone", "goneGen"]);
	});

	test("CLI spec review --base follows a linked configuration without repeating its content in an error", async () => {
		const outside = createProjectDir("config-outside", {
			"valid.json": '{ "exclude": ["src/gen/**"] }',
			"token.json": "secret-token",
		});
		const linkTo = (name: string) => (path: string) => symlinkSync(join(outside, name), path);
		expect((await removedSymbols({ config: linkTo("valid.json") })).removed).toEqual(["gone"]);
		const error = await removedSymbols({ config: linkTo("token.json") }).catch((e: Error) => e);
		expect(String(error)).toContain("config.json: it is not valid JSON");
		expect(String(error)).not.toContain("secret");
	});
});

describe("change review — both sides index the same files", () => {
	const spec = "specs/rooms.yaml";
	const A = "export function kept() {}\nexport function gone() {}\n";
	const withoutGone = "export function kept() {}\n";
	const big = `// ${"x".repeat(600_000)}\n`;

	type Files = Record<string, string>;
	function write(dir: string, files: Files) {
		for (const [rel, content] of Object.entries(files)) {
			mkdirSync(dirname(join(dir, rel)), { recursive: true });
			writeFileSync(join(dir, rel), content);
		}
	}

	async function review(root: string, ...rest: string[]) {
		const res = await runSpec(["review", spec, "--base", "main", "--scope", "src", ...rest], { cwd: root });
		expect(res.stderr).toBe("");
		expect(res.exitCode).toBe(0);
		const out = Bun.stripANSI(res.stdout);
		const listed = (kind: string) => [...out.matchAll(new RegExp(`\\[${kind}\\] (\\S+)`, "g"))].map((m) => m[1]);
		return {
			out,
			first: out.split("\n")[0]?.split(" — ")[1],
			removed: listed("removed-symbol"),
			unmapped: listed("unmapped-entry"),
		};
	}

	for (const project of ["", "packages/app"]) {
		/** A repository with `base` committed, and `change` made to the working tree of the indexed project. */
		const create = (base: Files, change: (root: string) => void, config?: object) => {
			const repo = createProjectDir("same-files", {});
			const root = join(repo, project);
			write(root, { [spec]: BASELINE_SPEC, "src/b.ts": "export function b() {}\n", ...base });
			runGit(repo, ["init", "-q", "-b", "main"]);
			runGit(repo, ["add", "-A", "-f"]);
			runGit(repo, ["commit", "-q", "-m", "base"]);
			write(root, { ".astrograph/config.json": JSON.stringify(config ?? {}) });
			change(root);
			return { repo, root };
		};

		describe(project || "repository root", () => {
			test("a tracked file that .gitignore matches", async () => {
				const { root } = create({ ".gitignore": "gen/\n", "src/gen/a.ts": A }, (dir) =>
					write(dir, { "src/gen/a.ts": withoutGone }),
				);
				const res = await review(root);
				expect(res.first).toBe("DRIFT DETECTED (1 warning)");
				expect(res.removed).toEqual(["src/gen/a.ts:gone"]);
			});

			test("a file with export-ignore", async () => {
				const { root } = create({ ".gitattributes": "src/lib export-ignore\n", "src/lib/a.ts": A }, (dir) =>
					write(dir, { "src/lib/a.ts": withoutGone }),
				);
				expect((await review(root)).removed).toEqual(["src/lib/a.ts:gone"]);
			});

			test("a file that grows past maxFileSize is not compared", async () => {
				const { root } = create({ "src/a.ts": A }, (dir) => write(dir, { "src/a.ts": withoutGone + big }));
				const res = await review(root);
				expect(res.first).toBe("1 FILE NOT COMPARED, no drift in what was checked");
				expect(res.out).toContain("  not compared: src/a.ts (");
				expect(res.removed).toEqual([]);
				expect(res.out).toContain("0 removed baseline symbol(s)");
			});

			test("an unresolved binding alone does not imply zero broken bindings", async () => {
				const bindings = "specs/rooms.bindings.yaml";
				const symbols = "version: 1\nbindings:\n  - operation: rooms.create\n    symbol: src/a.ts:kept\n";
				const { root } = create({ "src/a.ts": A, [bindings]: symbols }, (dir) => write(dir, { "src/a.ts": A + big }));
				const res = await review(root, "--bindings", bindings);
				expect(res.out).toContain("[unresolved-binding] src/a.ts:kept");
				expect(res.out).toContain("bindings & scope: broken bindings not computed");
			});

			test("a binding to a file that is not compared is not broken", async () => {
				const bindings = "specs/rooms.bindings.yaml";
				const symbols = BASELINE_BINDINGS.replace("booking.ts:createBooking", "a.ts:kept").replace(
					"booking.ts:BookingService.uniqueRescheduleSlot",
					"b.ts:missing",
				);
				const { root } = create({ "src/a.ts": A, [bindings]: symbols }, (dir) => write(dir, { "src/a.ts": A + big }));
				const res = await review(root, "--bindings", bindings);
				expect(res.out).toContain("bindings & scope: 1 broken · 0 removed");
				expect(res.out).toContain("[unresolved-binding] src/a.ts:kept — its file was not compared");
				expect(res.out).toContain("[missing-binding] src/b.ts:missing");
			});

			test("a file that is not compared does not hide another broken entry of the same operation", async () => {
				const bindings = "specs/rooms.bindings.yaml";
				const symbols = [
					"version: 1",
					"bindings:",
					"  - operation: rooms.create",
					"    symbol: src/a.ts:kept",
					"  - operation: rooms.create",
					"    symbol: src/b.ts:missing",
					"",
				].join("\n");
				const { root } = create({ "src/a.ts": A, [bindings]: symbols }, (dir) => write(dir, { "src/a.ts": A + big }));
				const res = await review(root, "--bindings", bindings);
				expect(res.out).toContain("bindings & scope: 1 broken · 0 removed");
				expect(res.out).toContain("[unresolved-binding] src/a.ts:kept — its file was not compared");
				expect(res.out).toContain("[missing-binding] src/b.ts:missing");
			});

			describe("bindings", () => {
				const bindings = "specs/rooms.bindings.yaml";
				/** Reviews `change` with every target bound to one operation. Gives the counts and the line of each entry. */
				const entries = async (targets: string[], base: Files, change: Files) => {
					const symbols = targets.map((target) => `  - operation: rooms.create\n    symbol: ${target}\n`).join("");
					const { root } = create({ [bindings]: `version: 1\nbindings:\n${symbols}`, ...base }, (dir) =>
						write(dir, change),
					);
					const { out } = await review(root, "--bindings", bindings);
					return {
						broken: out.match(/bindings & scope: (.*?) · /)?.[1],
						operation: out.match(/operation rooms\.create \[(.*?)\]/)?.[1],
						lines: [...out.matchAll(/^ {4}\[(\S+-binding)\] (\S+)/gm)].map((m) => `${m[1]} ${m[2]}`),
					};
				};
				const dup = { "src/x/c.ts": "export function dup() {}\n", "src/y/c.ts": "export function dup() {}\n" };

				test("a symbol missing from a file that shrinks below maxFileSize is broken", async () => {
					const res = await entries(["src/a.ts:gone"], { "src/a.ts": A + big }, { "src/a.ts": withoutGone });
					expect(res).toEqual({
						broken: "1 broken",
						operation: "missing-binding",
						lines: ["missing-binding src/a.ts:gone"],
					});
				});

				test("a target written with ./ is the same file", async () => {
					const res = await entries(["./src/a.ts:kept"], { "src/a.ts": A }, { "src/a.ts": A + big });
					expect(res).toEqual({
						broken: "broken bindings not computed",
						operation: "unresolved-binding",
						lines: ["unresolved-binding ./src/a.ts:kept"],
					});
				});

				test("an ambiguous entry stays broken beside one that was not compared", async () => {
					const res = await entries(["src/a.ts:kept", "c.ts:dup"], { "src/a.ts": A, ...dup }, { "src/a.ts": A + big });
					expect(res).toEqual({
						broken: "1 broken",
						operation: "ambiguous-binding",
						lines: ["unresolved-binding src/a.ts:kept", "ambiguous-binding c.ts:dup"],
					});
				});

				test("missing and ambiguous entries keep their own state", async () => {
					const res = await entries(["src/b.ts:missing", "c.ts:dup"], dup, {});
					expect(res).toEqual({
						broken: "1 broken",
						operation: "missing-binding",
						lines: ["missing-binding src/b.ts:missing", "ambiguous-binding c.ts:dup"],
					});
				});
			});

			test("more than five files that are not compared are all listed", async () => {
				const names = [1, 2, 3, 4, 5, 6, 7].map((n) => `src/a${n}.ts`);
				const { root } = create(Object.fromEntries(names.map((name) => [name, A])), (dir) =>
					write(dir, Object.fromEntries(names.map((name) => [name, A + big]))),
				);
				const res = await review(root);
				expect(res.first).toBe("7 FILES NOT COMPARED, no drift in what was checked");
				expect(res.out).toContain("src/a5.ts and 2 more, listed at the end (");
				expect(res.out).toContain(`Files not compared:\n${names.map((name) => `  - ${name}`).join("\n")}\n`);
			});

			test("a file that shrinks below maxFileSize is not compared", async () => {
				const { root } = create({ "src/a.ts": A + big, "src/c.ts": A }, (dir) =>
					write(dir, { "src/a.ts": withoutGone, "src/c.ts": withoutGone, "src/new.ts": withoutGone }),
				);
				const res = await review(root);
				expect(res.first).toBe("DRIFT DETECTED (2 warnings), 1 FILE NOT COMPARED");
				expect(res.out).toContain("  not compared: src/a.ts (");
				expect(res.removed).toEqual(["src/c.ts:gone"]);
				expect(res.unmapped).toEqual(["src/new.ts:kept"]);
			});

			test("a file that Git stops tracking and ignores is not compared", async () => {
				const { root } = create({ "src/gen/a.ts": A }, (dir) => {
					write(dir, { ".gitignore": "gen/\n" });
					runGit(dir, ["rm", "-q", "--cached", "src/gen/a.ts"]);
				});
				const res = await review(root);
				expect(res.first).toBe("1 FILE NOT COMPARED, no drift in what was checked");
				expect(res.removed).toEqual([]);
			});

			test("a negated .gitignore pattern does not cancel the excludes", async () => {
				const ignored = "!src/foo.min.js\n!src/gen/\n!src/gen/a.ts\n";
				const { root } = create(
					{ ".gitignore": ignored, "src/foo.min.js": A, "src/gen/a.ts": A },
					(dir) => write(dir, { "src/foo.min.js": withoutGone, "src/gen/a.ts": withoutGone }),
					{ exclude: ["src/gen/"] },
				);
				const res = await review(root);
				expect(res.first).toBe("NO DRIFT DETECTED");
				expect(res.removed).toEqual([]);
			});

			test("a tracked symbolic link counts on both sides", async () => {
				const { root } = create({ "src/a.ts": A }, () => {});
				symlinkSync("a.ts", join(root, "src/link.ts"));
				runGit(root, ["add", "-A"]);
				runGit(root, ["commit", "-q", "-m", "link"]);
				write(root, { "src/a.ts": withoutGone });
				const res = await review(root);
				expect(res.removed).toEqual(["src/a.ts:gone", "src/link.ts:gone"]);
				expect(res.unmapped).toEqual([]);
			});

			test("a symbolic link that leaves the project is not compared", async () => {
				const { repo, root } = create({ "src/a.ts": A }, () => {});
				const outside = createProjectDir("same-files-outside", { "x.ts": A });
				symlinkSync(join(outside, "x.ts"), join(root, "src/link.ts"));
				runGit(repo, ["add", "-A"]);
				runGit(repo, ["commit", "-q", "-m", "link"]);
				const res = await review(root);
				expect(res.first).toBe("1 FILE NOT COMPARED, no drift in what was checked");
				expect(res.out).toContain("not compared: src/link.ts (");
				expect(res.unmapped).toEqual([]);
			});

			test("a deleted link that left the project is not compared", async () => {
				const { repo, root } = create({ "src/a.ts": A }, () => {}, { exclude: ["src/skipped.ts"] });
				const outside = createProjectDir("same-files-outside", { "x.ts": A });
				for (const name of ["link.ts", "skipped.ts", "notes.txt"]) {
					symlinkSync(join(outside, "x.ts"), join(root, "src", name));
				}
				runGit(repo, ["add", "-A"]);
				runGit(repo, ["commit", "-q", "-m", "link"]);
				for (const name of ["link.ts", "skipped.ts", "notes.txt"]) rmSync(join(root, "src", name));
				const res = await review(root);
				expect(res.first).toBe("1 FILE NOT COMPARED, no drift in what was checked");
				expect(res.out).toContain("not compared: src/link.ts (");

				// The file is gone, so what was bound to it is broken, although nobody knows which symbols it had.
				const bindings = "specs/rooms.bindings.yaml";
				write(root, {
					[bindings]: "version: 1\nbindings:\n  - operation: rooms.create\n    symbol: src/link.ts:kept\n",
				});
				const bound = await review(root, "--bindings", bindings);
				expect(bound.out).toContain("bindings & scope: 1 broken");
				expect(bound.out).toContain("[missing-binding] src/link.ts:kept");
			});

			test("a link to a file whose name starts with two dots counts on both sides", async () => {
				const { root } = create({ "..foo.ts": A }, () => {});
				symlinkSync("../..foo.ts", join(root, "src/link.ts"));
				runGit(root, ["add", "-A"]);
				runGit(root, ["commit", "-q", "-m", "link"]);
				write(root, { "..foo.ts": withoutGone });
				const res = await review(root);
				expect(res.removed).toEqual(["..foo.ts:gone", "src/link.ts:gone"]);
				expect(res.out).not.toContain("NOT COMPARED");
			});

			test("a link follows its target when --changed starts with ./", async () => {
				const { root } = create({ "src/a.ts": A }, () => {});
				symlinkSync("a.ts", join(root, "src/link.ts"));
				runGit(root, ["add", "-A"]);
				runGit(root, ["commit", "-q", "-m", "link"]);
				write(root, { "src/a.ts": withoutGone });
				const res = await review(root, "--changed", "./src/a.ts");
				expect(res.removed).toEqual(["src/a.ts:gone", "src/link.ts:gone"]);
			});

			test("a file that cannot be looked at is not taken for a removed one", async () => {
				if (process.getuid?.() === 0) return; // root reads every folder
				const { root } = create({ "src/lock/a.ts": A }, () => {});
				chmodSync(join(root, "src/lock"), 0o000);
				try {
					const res = await review(root, "--changed", "src/lock/a.ts");
					expect(res.removed).toEqual([]);
					expect(res.out).toContain("not compared: src/lock/a.ts (");
				} finally {
					chmodSync(join(root, "src/lock"), 0o755);
				}
			});

			test("deleted and moved files are still reported", async () => {
				const base = {
					".gitignore": "gen/\n",
					"src/gen/a.ts": A,
					"src/move/m.ts": withoutGone,
					"src/case.ts": withoutGone,
				};
				const { root } = create(base, (dir) => {
					rmSync(join(dir, "src/gen/a.ts"));
					runGit(dir, ["mv", "src/move/m.ts", "src/moved.ts"]);
					runGit(dir, ["mv", "src/case.ts", "src/Case.ts"]);
					// The old folder now leads to the new place: the old path still opens, but the file moved.
					rmSync(join(dir, "src/move"), { recursive: true, force: true });
					mkdirSync(join(dir, "src/new"));
					writeFileSync(join(dir, "src/new/m.ts"), withoutGone);
					symlinkSync("new", join(dir, "src/move"));
				});
				const res = await review(root);
				expect(res.removed).toEqual([
					"src/case.ts:kept",
					"src/gen/a.ts:kept",
					"src/gen/a.ts:gone",
					"src/move/m.ts:kept",
				]);
				expect(res.unmapped).toEqual(["src/Case.ts:kept", "src/moved.ts:kept", "src/new/m.ts:kept"]);
				expect(res.out).not.toContain("NOT COMPARED");
			});

			test("a folder renamed only in letter case is reported as moved", async () => {
				const { root } = create({ "src/lib/a.ts": withoutGone }, (dir) => {
					runGit(dir, ["mv", "src/lib", "src/tmp"]);
					runGit(dir, ["mv", "src/tmp", "src/Lib"]);
				});
				const res = await review(root);
				expect(res.removed).toEqual(["src/lib/a.ts:kept"]);
				expect(res.unmapped).toEqual(["src/Lib/a.ts:kept"]);
				expect(res.out).not.toContain("NOT COMPARED");
			});

			test("an edit that keeps the size and the time of the file is seen", async () => {
				const time = new Date("2026-01-01T00:00:00Z");
				const { repo, root } = create({ "src/a.ts": A }, (dir) => {
					utimesSync(join(dir, "src/a.ts"), time, time);
					runGit(dir, ["add", "src/a.ts"]);
					write(dir, { "src/a.ts": A.replace("gone", "here") });
					utimesSync(join(dir, "src/a.ts"), time, time);
				});
				// As when Git wrote its index in the same instant: only the time of the index tells it to read the file.
				utimesSync(join(repo, ".git/index"), time, time);
				expect((await review(root)).removed).toEqual(["src/a.ts:gone"]);
			});

			test("nothing is written to the project or its Git folder", async () => {
				const { repo, root } = create({ "src/a.ts": A }, (dir) => write(dir, { "src/a.ts": withoutGone }));
				runGit(repo, ["config", "core.splitIndex", "true"]);
				write(repo, { ".git/hooks/post-index-change": "#!/bin/sh\ntouch hook-ran\n" });
				chmodSync(join(repo, ".git/hooks/post-index-change"), 0o755);
				write(repo, { ".git/monitor": "#!/bin/sh\ntouch monitor-ran\n" });
				chmodSync(join(repo, ".git/monitor"), 0o755);
				runGit(repo, ["config", "core.fsmonitor", join(repo, ".git/monitor")]);
				runGit(repo, ["config", "core.untrackedCache", "true"]);
				const snapshot = () =>
					(readdirSync(repo, { recursive: true, withFileTypes: true }) as Dirent[])
						.filter((entry) => entry.isFile() && !entry.name.startsWith("graph.db"))
						.map((entry) => join(entry.parentPath, entry.name))
						.map((path) => `${path} ${Bun.hash(readFileSync(path))}`)
						.sort();
				const before = snapshot();
				expect((await review(root)).removed).toEqual(["src/a.ts:gone"]);
				expect(snapshot()).toEqual(before);
				// The hook does run when nothing turns it off.
				runGit(repo, ["status"]);
				expect(existsSync(join(repo, "monitor-ran"))).toBe(true);
			});
		});
	}

	test("files that are not compared may be named with ./", () => {
		const [spec, bindings] = [validateSpecSource(BASELINE_SPEC, "s"), validateBindingsSource(BASELINE_BINDINGS, "b")];
		if (!spec.ok || !bindings.ok) throw new Error("invalid fixture");
		const report = reviewChange({
			baseline: { spec: spec.document, specFile: "s" },
			proposed: { spec: spec.document, specFile: "s", bindings: bindings.document, sourceRevision: "r" },
			notCompared: ["./src/b.ts", "src/a.ts", "src/b.ts", ""],
		});
		expect(report.notCompared).toEqual(["src/a.ts", "src/b.ts"]);
	});

	test("a project that the change adds has no baseline files", async () => {
		const repo = createProjectDir("same-files-new", { "README.md": "" });
		runGit(repo, ["init", "-q", "-b", "main"]);
		runGit(repo, ["add", "-A"]);
		runGit(repo, ["commit", "-q", "-m", "base"]);
		const root = join(repo, "packages/new");
		write(root, { [spec]: BASELINE_SPEC, "src/a.ts": A, ".astrograph/config.json": "{}" });
		const res = await review(root);
		expect(res.unmapped).toEqual(["src/a.ts:kept", "src/a.ts:gone"]);
	});
});
