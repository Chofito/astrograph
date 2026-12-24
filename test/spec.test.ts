import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runSpec } from "../src/cli/spec";
import { canonicalJson, renderSpecMarkdown, SPEC_SCHEMA, validateSpecSource } from "../src/spec";

const REPO_ROOT = resolve(import.meta.dir, "..");
const VALID_FIXTURE = join(REPO_ROOT, "test/fixtures/spec/rooms-turnover.yaml");
const DUPLICATE_KEY_FIXTURE = join(REPO_ROOT, "test/fixtures/spec/duplicate-key.yaml");

const workRoot = mkdtempSync(join(tmpdir(), "astrograph-spec-test-"));
afterAll(() => rmSync(workRoot, { recursive: true, force: true }));

function snapshotDir(dir: string): string[] {
	return readdirSync(dir, { recursive: true }).map(String).sort();
}

describe("spec validation — valid documents and empty project", () => {
	test("succeeds in an empty temp directory with no source or index and makes no writes", async () => {
		const emptyProject = mkdtempSync(join(workRoot, "empty-"));
		const specPath = join(emptyProject, "rooms-turnover.yaml");
		copyFileSync(VALID_FIXTURE, specPath);
		const beforeFiles = snapshotDir(emptyProject);
		const beforeContent = readFileSync(specPath, "utf8");

		const res = await runSpec(["validate", "rooms-turnover.yaml"], { cwd: emptyProject });
		const stdout = Bun.stripANSI(res.stdout);

		expect(res.exitCode).toBe(0);
		expect(res.stderr).toBe("");
		expect(stdout).toContain("rooms-turnover.yaml (spec v1) — valid");
		expect(stdout).toContain("2 operations · 1 rule · 3 examples · 6 planned checks · no implementation evidence");
		expect(stdout).toContain("rule rooms.turnover — Minimum 15-minute room turnover");
		expect(stdout).toContain("14 minutes between bookings is rejected [rooms.create, rooms.reschedule]");
		expect(stdout).toContain("exactly 15 minutes between bookings is allowed [rooms.create, rooms.reschedule]");
		expect(stdout).toContain("16 minutes between bookings is allowed [rooms.create, rooms.reschedule]");
		expect(stdout).toContain("planned, no evidence");

		// Strictly read-only: no .astrograph/ or other files written to the input directory.
		expect(snapshotDir(emptyProject)).toEqual(beforeFiles);
		expect(readFileSync(specPath, "utf8")).toBe(beforeContent);
	});

	test("distinguishes numbers from strings and preserves meaningful case names", () => {
		const yaml = `
version: 1
operations:
  - id: rooms.create
    title: Create booking
rules:
  - id: rooms.turnover
    title: Room turnover
    rationale: Numeric 14 and string "14" are distinct inputs.
    operations:
      - rooms.create
    examples:
      - name: "Numeric 14 minutes -> rejected"
        input:
          gapMinutes: 14
        expected:
          allowed: false
      - name: 'String "14" minutes -> type error'
        input:
          gapMinutes: "14"
        expected:
          error: invalid_gap_type
`;
		const result = validateSpecSource(yaml, "types.yaml");
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.plannedChecks.map((c) => c.exampleName)).toEqual([
			"Numeric 14 minutes -> rejected",
			'String "14" minutes -> type error',
		]);
		expect(result.document.rules[0]?.examples[0]?.input).toEqual({ gapMinutes: 14 });
		expect(result.document.rules[0]?.examples[1]?.input).toEqual({ gapMinutes: "14" });
		expect(canonicalJson({ gapMinutes: 14 })).not.toBe(canonicalJson({ gapMinutes: "14" }));
		expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
	});

	test("supports single-operation example scoping within a multi-operation rule", () => {
		const yaml = `
version: 1
operations:
  - id: rooms.create
    title: Create booking
  - id: rooms.reschedule
    title: Reschedule booking
rules:
  - id: rooms.turnover
    title: Room turnover
    rationale: Rescheduling must preserve the original slot when rejected.
    operations:
      - rooms.create
      - rooms.reschedule
    examples:
      - name: 14 minutes rejected on create
        operation: rooms.create
        input:
          gapMinutes: 14
        expected:
          allowed: false
          created: false
      - name: 14 minutes rejected on reschedule
        operation: rooms.reschedule
        input:
          gapMinutes: 14
        expected:
          allowed: false
          previousSlotPreserved: true
`;
		const result = validateSpecSource(yaml, "scoped.yaml");
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.plannedChecks).toEqual([
			{
				ruleId: "rooms.turnover",
				exampleName: "14 minutes rejected on create",
				operations: ["rooms.create"],
				status: "planned",
				evidence: "none",
			},
			{
				ruleId: "rooms.turnover",
				exampleName: "14 minutes rejected on reschedule",
				operations: ["rooms.reschedule"],
				status: "planned",
				evidence: "none",
			},
		]);
	});

	test("exports a Draft 2020-12 JSON Schema", () => {
		expect(SPEC_SCHEMA.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
		expect(SPEC_SCHEMA.additionalProperties).toBe(false);
	});
});

describe("spec validation — semantic and schema errors", () => {
	test("rejects duplicate keys with line/column location", () => {
		const source = readFileSync(DUPLICATE_KEY_FIXTURE, "utf8");
		const result = validateSpecSource(source, "duplicate-key.yaml");
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.diagnostics.length).toBe(1);
		expect(result.diagnostics[0]?.stage).toBe("yaml");
		expect(result.diagnostics[0]?.location).toEqual({ line: 17, col: 11 });
		expect(result.diagnostics[0]?.message).toContain('duplicate key "gapMinutes"');
		expect(result.diagnostics[0]?.message).toContain("line 16");
	});

	test("rejects duplicate operation IDs, duplicate rule IDs, and duplicate example names", () => {
		const yaml = `version: 1
operations:
  - id: rooms.create
    title: Create
  - id: rooms.create
    title: Duplicate create
rules:
  - id: rooms.turnover
    title: Turnover 1
    rationale: First rule
    operations:
      - rooms.create
    examples:
      - name: 14 minutes
        input: { gapMinutes: 14 }
        expected: { allowed: false }
      - name: 14 minutes
        input: { gapMinutes: 13 }
        expected: { allowed: false }
  - id: rooms.turnover
    title: Turnover 2
    rationale: Duplicate rule
    operations:
      - rooms.create
    examples:
      - name: 15 minutes
        input: { gapMinutes: 15 }
        expected: { allowed: true }
`;
		const result = validateSpecSource(yaml, "dups.yaml");
		expect(result.ok).toBe(false);
		if (result.ok) return;
		const messages = result.diagnostics.map((d) => `${d.location?.line}:${d.message}`);
		expect(messages.some((m) => m.includes('5:duplicate operation id "rooms.create"'))).toBe(true);
		expect(messages.some((m) => m.includes('17:duplicate example name "14 minutes"'))).toBe(true);
		expect(messages.some((m) => m.includes('20:duplicate rule id "rooms.turnover"'))).toBe(true);
	});

	test("rejects unknown operations in rules and examples", () => {
		const yaml = `version: 1
operations:
  - id: rooms.create
    title: Create
  - id: rooms.cancel
    title: Cancel
rules:
  - id: rooms.turnover
    title: Turnover
    rationale: Gap rule
    operations:
      - rooms.create
      - rooms.unknown
    examples:
      - name: scoped to unlisted operation
        operation: rooms.cancel
        input: { gapMinutes: 14 }
        expected: { allowed: false }
      - name: scoped to unknown operation
        operation: rooms.missing
        input: { gapMinutes: 15 }
        expected: { allowed: true }
`;
		const result = validateSpecSource(yaml, "unknown-op.yaml");
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.diagnostics).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					stage: "semantic",
					location: { line: 13, col: 9 },
					message: expect.stringContaining('unknown operation "rooms.unknown"'),
				}),
				expect.objectContaining({
					stage: "semantic",
					location: { line: 16, col: 20 },
					message: expect.stringContaining('not listed in rule "rooms.turnover"'),
				}),
				expect.objectContaining({
					stage: "semantic",
					location: { line: 20, col: 20 },
					message: expect.stringContaining('unknown operation "rooms.missing"'),
				}),
			]),
		);
	});

	test("rejects conflicting expectations for identical inputs (even with different key order)", () => {
		const yaml = `version: 1
operations:
  - id: rooms.create
    title: Create
  - id: rooms.reschedule
    title: Reschedule
rules:
  - id: rooms.turnover
    title: Turnover
    rationale: Gap rule
    operations:
      - rooms.create
      - rooms.reschedule
    examples:
      - name: 15 minutes allowed
        input:
          gapMinutes: 15
          room: "A"
        expected:
          allowed: true
      - name: 15 minutes rejected
        input:
          room: "A"
          gapMinutes: 15
        expected:
          allowed: false
`;
		const result = validateSpecSource(yaml, "conflict.yaml");
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.diagnostics.length).toBe(1);
		expect(result.diagnostics[0]?.stage).toBe("semantic");
		expect(result.diagnostics[0]?.location?.line).toBe(26);
		expect(result.diagnostics[0]?.message).toContain("conflicting expectation for identical input");
		expect(result.diagnostics[0]?.message).toContain("rooms.create, rooms.reschedule");
		expect(result.diagnostics[0]?.message).toContain('example "15 minutes allowed"');
	});

	test("rejects invalid types (e.g. numeric case name or string version)", () => {
		const yaml = `version: "1"
operations:
  - id: rooms.create
    title: Create
rules:
  - id: rooms.turnover
    title: Turnover
    rationale: Gap rule
    operations:
      - rooms.create
    examples:
      - name: 14
        input: { gapMinutes: 14 }
        expected: { allowed: false }
`;
		const result = validateSpecSource(yaml, "bad-types.yaml");
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.diagnostics).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					stage: "schema",
					pointer: "/version",
					location: { line: 1, col: 10 },
					message: expect.stringContaining("invalid type"),
				}),
				expect.objectContaining({
					stage: "schema",
					pointer: "/rules/0/examples/0/name",
					location: { line: 12, col: 15 },
					message: expect.stringContaining("must be string"),
				}),
			]),
		);
	});

	test("rejects runtime/verification fields and unsupported expression or command fields", () => {
		const yaml = `version: 1
operations:
  - id: rooms.create
    title: Create
rules:
  - id: rooms.turnover
    title: Turnover
    rationale: Gap rule
    verified: true
    expression: "gapMinutes >= 15"
    operations:
      - rooms.create
    examples:
      - name: 14 minutes
        status: passed
        command: "bun test"
        input: { gapMinutes: 14 }
        expected: { allowed: false }
`;
		const result = validateSpecSource(yaml, "runtime-expr.yaml");
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.diagnostics).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					stage: "schema",
					location: { line: 9, col: 5 },
					message: expect.stringContaining("cannot be declared verified"),
				}),
				expect.objectContaining({
					stage: "schema",
					location: { line: 10, col: 5 },
					message: expect.stringContaining("unsupported expression/command field"),
				}),
				expect.objectContaining({
					stage: "schema",
					location: { line: 15, col: 9 },
					message: expect.stringContaining("cannot be declared verified"),
				}),
				expect.objectContaining({
					stage: "schema",
					location: { line: 16, col: 9 },
					message: expect.stringContaining("unsupported expression/command field"),
				}),
			]),
		);
	});
});

describe("spec validation — strict JSON-compatible YAML subset", () => {
	test("rejects YAML anchors and aliases with actionable diagnostics", () => {
		const yaml = `version: 1
operations:
  - id: rooms.create
    title: Create
rules:
  - id: rooms.turnover
    title: Turnover
    rationale: Gap rule
    operations:
      - rooms.create
    examples:
      - name: first
        input: &shared
          gapMinutes: 14
        expected: { allowed: false }
      - name: second
        input: *shared
        expected: { allowed: false }
`;
		const result = validateSpecSource(yaml, "alias.yaml");
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.diagnostics.some((d) => d.message.includes('YAML anchor "&shared"'))).toBe(true);
		expect(result.diagnostics.some((d) => d.message.includes('YAML alias "*shared"'))).toBe(true);
	});

	test("rejects custom and explicit YAML tags", () => {
		const yaml = `version: 1
operations:
  - id: rooms.create
    title: Create
rules:
  - id: rooms.turnover
    title: Turnover
    rationale: Gap rule
    operations:
      - rooms.create
    examples:
      - name: tagged input
        input:
          gapMinutes: !minutes 14
        expected:
          allowed: !!bool false
`;
		const result = validateSpecSource(yaml, "tags.yaml");
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.diagnostics.some((d) => d.message.includes('YAML tag "!minutes"'))).toBe(true);
		expect(result.diagnostics.some((d) => d.message.includes('YAML tag "tag:yaml.org,2002:bool"'))).toBe(true);
	});

	test("rejects implicit non-JSON values (YAML 1.1 booleans, dates, ~, .inf, .nan, hex/octal, empty, non-string keys)", () => {
		const yaml = `version: 1
operations:
  - id: rooms.create
    title: Create
rules:
  - id: rooms.turnover
    title: Turnover
    rationale: Gap rule
    operations:
      - rooms.create
    examples:
      - name: non-json values
        input:
          yamlBool: yes
          upperBool: True
          date: 2026-12-18
          tildeNull: ~
          emptyVal:
          infVal: .inf
          nanVal: .nan
          hexVal: 0x10
          octVal: 0755
          14: numericKey
        expected:
          allowed: false
`;
		const result = validateSpecSource(yaml, "non-json.yaml");
		expect(result.ok).toBe(false);
		if (result.ok) return;
		const text = result.diagnostics.map((d) => d.message).join("\n");
		expect(text).toContain('unquoted YAML 1.1 boolean "yes"');
		expect(text).toContain('YAML boolean "True"');
		expect(text).toContain('unquoted date/timestamp "2026-12-18"');
		expect(text).toContain('implicit YAML null "~"');
		expect(text).toContain("implicit empty/null value");
		expect(text).toContain('non-JSON number ".inf"');
		expect(text).toContain('non-JSON number ".nan"');
		expect(text).toContain('non-JSON number "0x10"');
		expect(text).toContain('non-JSON number "0755"');
		expect(text).toContain('mapping key "14" must be a string');
	});

	test("accepts quoted versions of YAML-special scalars as JSON strings", () => {
		const yaml = `version: 1
operations:
  - id: rooms.create
    title: Create
rules:
  - id: rooms.turnover
    title: Turnover
    rationale: Quoted scalars are plain JSON strings.
    operations:
      - rooms.create
    examples:
      - name: quoted strings
        input:
          answer: "yes"
          date: "2026-12-18"
          code: "0755"
          nullable: null
          "14": "string key"
        expected:
          allowed: true
`;
		const result = validateSpecSource(yaml, "quoted.yaml");
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.document.rules[0]?.examples[0]?.input).toEqual({
			answer: "yes",
			date: "2026-12-18",
			code: "0755",
			nullable: null,
			"14": "string key",
		});
	});

	test("rejects multi-document YAML streams", () => {
		const yaml = `${readFileSync(VALID_FIXTURE, "utf8")}---\nversion: 1\n`;
		const result = validateSpecSource(yaml, "multi.yaml");
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.diagnostics.some((d) => d.message.includes("multi-document YAML"))).toBe(true);
	});

	test("rejects YAML merge keys and quoted-vs-plain duplicate keys", () => {
		const yaml = `version: 1
operations:
  - id: rooms.create
    title: Create
rules:
  - id: rooms.turnover
    title: Turnover
    rationale: Gap rule
    operations:
      - rooms.create
    examples:
      - name: merge and quoted dup
        input:
          "<<": ignored
          <<: invalid
          "gapMinutes": 14
          gapMinutes: 15
        expected:
          allowed: false
`;
		const result = validateSpecSource(yaml, "merge-dup.yaml");
		expect(result.ok).toBe(false);
		if (result.ok) return;
		const text = result.diagnostics.map((d) => d.message).join("\n");
		expect(text).toContain('YAML merge key "<<"');
		expect(text).toContain('duplicate key "gapMinutes"');
	});

	test("handles CLI usage, missing files, and directory paths cleanly", async () => {
		const help = await runSpec(["--help"], { cwd: workRoot });
		expect(help.exitCode).toBe(0);
		expect(help.stdout).toContain("validate <file>");

		const missing = await runSpec(["validate", "does-not-exist.yaml"], { cwd: workRoot });
		expect(missing.exitCode).toBe(1);
		expect(missing.stderr).toContain("cannot read file");

		const dirErr = await runSpec(["validate", "."], { cwd: workRoot });
		expect(dirErr.exitCode).toBe(1);
		expect(dirErr.stderr).toContain("not a regular file");

		await expect(runSpec(["validate"], { cwd: workRoot })).rejects.toThrow("missing <file>");
		await expect(runSpec(["unknown"], { cwd: workRoot })).rejects.toThrow('unknown spec subcommand "unknown"');
	});
});

test("Markdown identifies every source rule and keeps JSON strings inside one cell", () => {
	const result = validateSpecSource(readFileSync(VALID_FIXTURE, "utf8"), "rooms.yaml");
	if (!result.ok) throw new Error("invalid room fixture");
	result.document.rules.push({
		id: "rooms.label",
		title: "Room label",
		rationale: "Preserve the display name.",
		operations: ["rooms.create"],
		examples: [{ name: "label", input: { name: "A|`B`\nC" }, expected: "A|B" }],
	});
	const output = renderSpecMarkdown(result.document);
	expect(output.split("\n")[0]).toBe("<!-- astrograph:generated rules=rooms.label,rooms.turnover -->");
	expect(output).toContain('| label | All | ``{"name":"A\\|`B`\\nC"}`` | `"A\\|B"` |');
});

describe("compiled binary — spec validate and render end-to-end", () => {
	const binPath = join(workRoot, process.platform === "win32" ? "astrograph.exe" : "astrograph");

	beforeAll(() => {
		const build = Bun.spawnSync(["bun", "build", "src/bin.ts", "--compile", "--outfile", binPath], {
			cwd: REPO_ROOT,
			stdout: "pipe",
			stderr: "pipe",
		});
		if (build.exitCode !== 0) {
			throw new Error(`compile failed: ${build.stderr.toString()}`);
		}
	});

	function runCompiled(args: string[], cwd: string) {
		const proc = Bun.spawnSync([binPath, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
		return {
			exitCode: proc.exitCode,
			stdout: proc.stdout.toString(),
			stderr: proc.stderr.toString(),
		};
	}

	test("spec render preserves the room boundaries and is independent of the checkout", () => {
		const source = readFileSync(VALID_FIXTURE, "utf8")
			.replace("14 minutes between bookings is rejected", '"Café | 14 minutes\\nis rejected"')
			.replace(
				"16 minutes between bookings is allowed",
				"16 minutes between bookings is allowed\n        operation: rooms.create",
			);
		const expected = [
			"<!-- astrograph:generated rules=rooms.turnover -->",
			"",
			"# Rule specifications",
			"",
			"Planned examples only. No implementation evidence.",
			"",
			"## `rooms.turnover` — Minimum 15-minute room turnover",
			"",
			"**Rationale** Rooms need at least 15 minutes between consecutive reservations so staff<br>can reset the space. Rejecting a shorter gap must leave the calendar unchanged.",
			"",
			"**Operations**",
			"",
			"- `rooms.create` — Create a room booking",
			"- `rooms.reschedule` — Reschedule a room booking",
			"",
			"| Example | Operation | Input | Expected |",
			"| --- | --- | --- | --- |",
			'| Café \\| 14 minutes<br>is rejected | All | `{"gapMinutes":14}` | `{"allowed":false,"calendarChanged":false}` |',
			'| exactly 15 minutes between bookings is allowed | All | `{"gapMinutes":15}` | `{"allowed":true,"calendarChanged":true}` |',
			'| 16 minutes between bookings is allowed | `rooms.create` | `{"gapMinutes":16}` | `{"allowed":true,"calendarChanged":true}` |',
			"",
		].join("\n");

		for (const name of ["rooms.yaml", "moved.yaml"]) {
			const dir = mkdtempSync(join(workRoot, "render-"));
			writeFileSync(join(dir, name), source);
			const result = runCompiled(["spec", "render", name], dir);
			expect(result).toEqual({ exitCode: 0, stdout: expected, stderr: "" });
			expect(snapshotDir(dir)).toEqual([name]);
		}
	});

	test("spec render --check shows a changed expectation at 15 minutes and leaves both files alone", () => {
		const dir = mkdtempSync(join(workRoot, "compare-"));
		const yaml = join(dir, "rooms.yaml");
		const markdown = join(dir, "rooms.md");
		const source = readFileSync(VALID_FIXTURE, "utf8");
		writeFileSync(yaml, source);
		const args = ["spec", "render", "rooms.yaml"];
		const original = runCompiled(args, dir);
		expect(original.exitCode).toBe(0);
		writeFileSync(markdown, original.stdout);
		const check = () => runCompiled([...args, "--check", "rooms.md"], dir);
		expect(check()).toEqual({ exitCode: 0, stdout: "", stderr: "" });
		expect(readFileSync(yaml, "utf8")).toBe(source);

		writeFileSync(markdown, original.stdout.replaceAll("\n", "\r\n"));
		expect(check().stderr).toContain("\\r");
		writeFileSync(markdown, original.stdout);
		const changed = source.replace("allowed: true", "allowed: false");
		writeFileSync(yaml, changed);
		const stale = check();
		expect(stale.exitCode).toBe(1);
		expect(stale.stdout).toBe("");
		expect(stale.stderr).toContain("rooms.md");
		expect(stale.stderr).toMatch(/- .*"gapMinutes":15.*"allowed":true/);
		expect(stale.stderr).toMatch(/\+ .*"gapMinutes":15.*"allowed":false/);
		expect(readFileSync(markdown, "utf8")).toBe(original.stdout);
		expect(readFileSync(yaml, "utf8")).toBe(changed);
		expect(snapshotDir(dir)).toEqual(["rooms.md", "rooms.yaml"]);
	});

	test("spec render rejects invalid specs and does not create a missing comparison file", () => {
		const dir = mkdtempSync(join(workRoot, "invalid-"));
		const invalid = runCompiled(["spec", "render", DUPLICATE_KEY_FIXTURE], dir);
		expect(invalid.exitCode).toBe(1);
		expect(invalid.stdout).toBe("");
		expect(invalid.stderr).toContain('duplicate key "gapMinutes"');
		const missing = runCompiled(["spec", "render", VALID_FIXTURE, "--check", "missing.md"], dir);
		expect(missing.exitCode).toBe(1);
		expect(missing.stdout).toBe("");
		expect(missing.stderr).toContain("missing.md");
		expect(snapshotDir(dir)).toEqual([]);
	});

	test("valid fixture succeeds in an empty temp dir with zero writes", () => {
		const emptyDir = mkdtempSync(join(workRoot, "bin-valid-"));
		const target = join(emptyDir, "rooms-turnover.yaml");
		copyFileSync(VALID_FIXTURE, target);
		const before = snapshotDir(emptyDir);

		const res = runCompiled(["spec", "validate", "rooms-turnover.yaml"], emptyDir);

		expect(res.exitCode).toBe(0);
		expect(res.stderr).toBe("");
		expect(res.stdout).toContain("rooms-turnover.yaml (spec v1) — valid");
		expect(res.stdout).toContain("no implementation evidence");
		expect(res.stdout).toContain("14 minutes between bookings is rejected");
		expect(res.stdout).toContain("exactly 15 minutes between bookings is allowed");
		expect(res.stdout).toContain("16 minutes between bookings is allowed");
		expect(snapshotDir(emptyDir)).toEqual(before);
	});

	test("duplicate-key fixture fails with location and nonzero exit through compiled binary", () => {
		const emptyDir = mkdtempSync(join(workRoot, "bin-dup-"));
		const target = join(emptyDir, "duplicate-key.yaml");
		copyFileSync(DUPLICATE_KEY_FIXTURE, target);
		const before = snapshotDir(emptyDir);

		const res = runCompiled(["spec", "validate", "duplicate-key.yaml"], emptyDir);

		expect(res.exitCode).toBe(1);
		expect(res.stdout).toBe("");
		expect(res.stderr).toContain("duplicate-key.yaml:17:11");
		expect(res.stderr).toContain('duplicate key "gapMinutes"');
		expect(snapshotDir(emptyDir)).toEqual(before);
	});

	test("rejects conflicting examples through compiled binary with no writes", () => {
		const emptyDir = mkdtempSync(join(workRoot, "bin-conflict-"));
		const file = join(emptyDir, "conflict.yaml");
		writeFileSync(
			file,
			`version: 1
operations:
  - id: rooms.create
    title: Create
rules:
  - id: rooms.turnover
    title: Turnover
    rationale: Must not conflict.
    operations:
      - rooms.create
    examples:
      - name: 15 min pass
        input: { gapMinutes: 15 }
        expected: { allowed: true }
      - name: 15 min fail
        input: { gapMinutes: 15 }
        expected: { allowed: false }
`,
		);
		const before = snapshotDir(emptyDir);

		const res = runCompiled(["spec", "validate", "conflict.yaml"], emptyDir);

		expect(res.exitCode).toBe(1);
		expect(res.stdout).toBe("");
		expect(res.stderr).toContain("conflict.yaml:17:");
		expect(res.stderr).toContain("conflicting expectation for identical input");
		expect(snapshotDir(emptyDir)).toEqual(before);
	});

	test("rejects aliases, custom tags, and implicit non-JSON values through compiled binary", () => {
		const emptyDir = mkdtempSync(join(workRoot, "bin-subset-"));
		writeFileSync(
			join(emptyDir, "subset.yaml"),
			`version: 1
operations:
  - id: rooms.create
    title: Create
rules:
  - id: rooms.turnover
    title: Turnover
    rationale: Strict JSON-compatible YAML subset.
    operations:
      - rooms.create
    examples:
      - name: bad subset features
        input: &base
          when: 2026-12-18
          flag: yes
          tagged: !custom 14
        expected: *base
`,
		);
		const before = snapshotDir(emptyDir);

		const res = runCompiled(["spec", "validate", "subset.yaml"], emptyDir);

		expect(res.exitCode).toBe(1);
		expect(res.stdout).toBe("");
		expect(res.stderr).toContain('YAML anchor "&base"');
		expect(res.stderr).toContain('YAML alias "*base"');
		expect(res.stderr).toContain('YAML tag "!custom"');
		expect(res.stderr).toContain('unquoted date/timestamp "2026-12-18"');
		expect(res.stderr).toContain('unquoted YAML 1.1 boolean "yes"');
		expect(snapshotDir(emptyDir)).toEqual(before);
	});
});
