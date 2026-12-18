import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runSpec } from "../src/cli/spec";
import { Project } from "../src/core";
import {
	BINDINGS_SCHEMA,
	resolveBindings,
	reverseLookupBindings,
	validateBindingsFile,
	validateBindingsSource,
	validateSpecFile,
	validateSpecSource,
} from "../src/spec";

const REPO_ROOT = resolve(import.meta.dir, "..");
const PILOT_SPEC = join(REPO_ROOT, "test/fixtures/spec/navigation-callers.yaml");
const PILOT_BINDINGS = join(REPO_ROOT, "test/fixtures/spec/navigation-callers.bindings.yaml");

const workRoot = mkdtempSync(join(tmpdir(), "astrograph-bindings-test-"));
afterAll(() => rmSync(workRoot, { recursive: true, force: true }));

function createTempProject(prefix: string, files: Record<string, string>): string {
	const dir = mkdtempSync(join(workRoot, `${prefix}-`));
	for (const [rel, content] of Object.entries(files)) {
		const abs = join(dir, rel);
		mkdirSync(dirname(abs), { recursive: true });
		writeFileSync(abs, content, "utf8");
	}
	return dir;
}

function mustSpec(yaml: string, file = "spec.yaml") {
	const res = validateSpecSource(yaml, file);
	if (!res.ok) throw new Error(`invalid spec fixture: ${res.diagnostics.map((d) => d.message).join("; ")}`);
	return res.document;
}

function mustBindings(yaml: string, file = "bindings.yaml") {
	const res = validateBindingsSource(yaml, file);
	if (!res.ok) throw new Error(`invalid bindings fixture: ${res.diagnostics.map((d) => d.message).join("; ")}`);
	return res.document;
}

const TWO_RULE_SPEC = `
version: 1
operations:
  - id: orders.create
    title: Create order
  - id: orders.cancel
    title: Cancel order
rules:
  - id: orders.non-empty
    title: Order must have at least one line item
    rationale: Empty orders cannot be fulfilled.
    operations:
      - orders.create
    examples:
      - name: empty items rejected
        input: { items: 0 }
        expected: { allowed: false }
  - id: orders.audit-log
    title: Order mutations record an audit entry
    rationale: Compliance requires an entry for creation and cancellation.
    operations:
      - orders.create
      - orders.cancel
    examples:
      - name: create records audit entry
        operation: orders.create
        input: { items: 1 }
        expected: { audited: true }
      - name: cancel records audit entry
        operation: orders.cancel
        input: { orderId: "ord-1" }
        expected: { audited: true }
`;

describe("operation bindings — schema and semantic validation", () => {
	test("exports a Draft 2020-12 JSON Schema with additionalProperties: false", () => {
		expect(BINDINGS_SCHEMA.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
		expect(BINDINGS_SCHEMA.additionalProperties).toBe(false);
	});

	test("rejects SQLite symbol IDs, runtime evidence fields, command fields, and duplicate entries", () => {
		const sqliteIdHash = validateBindingsSource(
			`
version: 1
bindings:
  - operation: orders.create
    symbol: "#42"
`,
			"id-hash.yaml",
		);
		expect(sqliteIdHash.ok).toBe(false);
		if (!sqliteIdHash.ok) {
			expect(sqliteIdHash.diagnostics[0]?.stage).toBe("semantic");
			expect(sqliteIdHash.diagnostics[0]?.message).toContain("SQLite symbol ID");
		}

		const sqliteIdNumeric = validateBindingsSource(
			`
version: 1
bindings:
  - operation: orders.create
    symbol: "42"
`,
			"id-num.yaml",
		);
		expect(sqliteIdNumeric.ok).toBe(false);
		if (!sqliteIdNumeric.ok) {
			expect(sqliteIdNumeric.diagnostics[0]?.message).toContain("SQLite symbol ID");
		}

		const symbolIdField = validateBindingsSource(
			`
version: 1
bindings:
  - operation: orders.create
    symbol: src/a.ts:handle
    symbolId: 42
`,
			"id-field.yaml",
		);
		expect(symbolIdField.ok).toBe(false);
		if (!symbolIdField.ok) {
			expect(symbolIdField.diagnostics[0]?.message).toContain("SQLite symbol ID");
		}

		const evidenceField = validateBindingsSource(
			`
version: 1
bindings:
  - operation: orders.create
    symbol: src/a.ts:handle
    verified: true
`,
			"verified.yaml",
		);
		expect(evidenceField.ok).toBe(false);
		if (!evidenceField.ok) {
			expect(evidenceField.diagnostics[0]?.message).toContain("not behavioral evidence");
		}

		const duplicate = validateBindingsSource(
			`
version: 1
bindings:
  - operation: orders.create
    symbol: src/a.ts:handle
  - operation: orders.create
    symbol: ./src/a.ts:handle
`,
			"dup.yaml",
		);
		expect(duplicate.ok).toBe(false);
		if (!duplicate.ok) {
			expect(duplicate.diagnostics[0]?.stage).toBe("semantic");
			expect(duplicate.diagnostics[0]?.message).toContain("duplicate binding");
		}
	});
});

describe("operation bindings — resolution, refactors, reverse lookup and rebuild", () => {
	test("allows authoring rules before any mapping exists (unbound, no index, no writes)", async () => {
		const emptyDir = mkdtempSync(join(workRoot, "unbound-"));
		writeFileSync(join(emptyDir, "spec.yaml"), TWO_RULE_SPEC, "utf8");
		const before = readdirSync(emptyDir).sort();

		const res = await runSpec(["bindings", "spec.yaml"], { cwd: emptyDir });
		const stdout = Bun.stripANSI(res.stdout);

		expect(res.exitCode).toBe(0);
		expect(res.stderr).toBe("");
		expect(stdout).toContain("0 bound · 2 unbound · 0 missing · 0 ambiguous");
		expect(stdout).toContain("no behavioral evidence");
		expect(stdout).toContain("operation orders.create [unbound]");
		expect(stdout).toContain("rules: orders.non-empty, orders.audit-log");
		expect(stdout).toContain("operation orders.cancel [unbound]");
		expect(readdirSync(emptyDir).sort()).toEqual(before);
	});

	test("resolves qualified binding with duplicate bare names in separate files, never silently guessing", async () => {
		const dir = createTempProject("dup-names", {
			"src/orders.ts": `
function validateCart(count: number) { return count > 0; }
export function handle(items: number) {
  return validateCart(items);
}
`,
			"src/billing.ts": `
export function handle(amount: number) {
  return amount > 0;
}
`,
			"src/dual.ts": `
export const Token = { kind: "bearer" } as const;
export type Token = typeof Token;
`,
		});

		const project = Project.open(dir, { create: true });
		try {
			await project.sync();
			const spec = mustSpec(TWO_RULE_SPEC);

			// 1. Qualified binding resolves strictly to src/orders.ts:handle and serves both rules.
			const bindings = mustBindings(`
version: 1
bindings:
  - operation: orders.create
    symbol: src/orders.ts:handle
`);
			const resolved = resolveBindings({ spec, bindings, graph: project.graph });
			const createOp = resolved.operations.find((o) => o.operation.id === "orders.create");
			const cancelOp = resolved.operations.find((o) => o.operation.id === "orders.cancel");

			expect(createOp?.status).toBe("bound");
			expect(createOp?.evidence).toBe("none");
			expect(createOp?.rules.map((r) => r.id)).toEqual(["orders.non-empty", "orders.audit-log"]);
			expect(createOp?.entries[0]?.symbol?.path).toBe("src/orders.ts");
			expect(createOp?.entries[0]?.symbol?.qualifiedName).toBe("handle");
			expect(createOp?.entries[0]?.evidence).toBe("none");
			expect(cancelOp?.status).toBe("unbound");

			// 2. Unqualified bare name matching two files is reported as ambiguous with both candidates.
			const ambiguousBindings = mustBindings(`
version: 1
bindings:
  - operation: orders.create
    symbol: handle
  - operation: orders.cancel
    symbol: src/dual.ts:Token
`);
			const amb = resolveBindings({ spec, bindings: ambiguousBindings, graph: project.graph });
			const ambCreate = amb.operations.find((o) => o.operation.id === "orders.create");
			const ambCancel = amb.operations.find((o) => o.operation.id === "orders.cancel");

			expect(ambCreate?.status).toBe("ambiguous");
			expect(ambCreate?.entries[0]?.symbol).toBeUndefined();
			expect(ambCreate?.entries[0]?.candidates.map((c) => `${c.path}:${c.qualifiedName}`)).toEqual([
				"src/billing.ts:handle",
				"src/orders.ts:handle",
			]);

			// Same-file duplicate qualified names (const Token + type Token) are also ambiguous.
			expect(ambCancel?.status).toBe("ambiguous");
			expect(ambCancel?.entries[0]?.candidates.length).toBe(2);
			expect(ambCancel?.entries[0]?.candidates.map((c) => c.kind).sort()).toEqual(["constant", "type"]);

			// 3. Reverse lookup from src/orders.ts:handle finds orders.create + both rules;
			//    reverse lookup from src/billing.ts:handle finds 0 operations and 0 rules;
			//    reverse lookup from bare "handle" refuses to pick one and reports ambiguous.
			const revOrders = reverseLookupBindings({
				graph: project.graph,
				spec,
				bindings,
				target: "src/orders.ts:handle",
			});
			expect(revOrders.status).toBe("resolved");
			expect(revOrders.evidence).toBe("none");
			expect(revOrders.operations.map((o) => o.id)).toEqual(["orders.create"]);
			expect(revOrders.rules.map((r) => r.id)).toEqual(["orders.non-empty", "orders.audit-log"]);

			const revBilling = reverseLookupBindings({
				graph: project.graph,
				spec,
				bindings,
				target: "src/billing.ts:handle",
			});
			expect(revBilling.status).toBe("resolved");
			expect(revBilling.operations).toEqual([]);
			expect(revBilling.rules).toEqual([]);

			const revBare = reverseLookupBindings({
				graph: project.graph,
				spec,
				bindings,
				target: "handle",
			});
			expect(revBare.status).toBe("ambiguous");
			expect(revBare.candidates.map((c) => `${c.path}:${c.qualifiedName}`)).toEqual([
				"src/billing.ts:handle",
				"src/orders.ts:handle",
			]);
		} finally {
			project.close();
		}
	});

	test("helper rename preserves binding; entry rename or removal invalidates it with candidates; index rebuild matches", async () => {
		const dir = createTempProject("refactor", {
			"src/orders.ts": `
function checkItems(count: number) { return count > 0; }
export function createOrder(items: number) {
  return checkItems(items);
}
`,
			"src/cancel.ts": `
export function cancelOrder(id: string) {
  return id.length > 0;
}
`,
		});

		const spec = mustSpec(TWO_RULE_SPEC);
		const bindings = mustBindings(`
version: 1
bindings:
  - operation: orders.create
    symbol: src/orders.ts:createOrder
  - operation: orders.cancel
    symbol: src/cancel.ts:cancelOrder
`);

		const project = Project.open(dir, { create: true });
		try {
			await project.sync();
			const initial = resolveBindings({ spec, bindings, graph: project.graph });
			expect(initial.operations.map((o) => o.status)).toEqual(["bound", "bound"]);

			// Rename internal helper checkItems -> verifyLineItems: binding stays valid!
			writeFileSync(
				join(dir, "src/orders.ts"),
				`
function verifyLineItems(count: number) { return count > 0; }
export function createOrder(items: number) {
  return verifyLineItems(items);
}
`,
				"utf8",
			);
			await project.sync();
			const afterHelperRename = resolveBindings({ spec, bindings, graph: project.graph });
			expect(afterHelperRename.operations.map((o) => o.status)).toEqual(["bound", "bound"]);

			// Rebuild index from scratch (SQLite IDs regenerated): forward and reverse answers match!
			project.close();
			Project.resetDatabase(dir);
			const rebuilt = Project.open(dir, { create: true });
			try {
				await rebuilt.sync();
				const afterRebuild = resolveBindings({ spec, bindings, graph: rebuilt.graph });
				expect(afterRebuild.operations.map((o) => o.status)).toEqual(["bound", "bound"]);
				expect(afterRebuild.operations[0]?.entries[0]?.symbol?.path).toBe("src/orders.ts");
				expect(afterRebuild.operations[0]?.entries[0]?.symbol?.qualifiedName).toBe("createOrder");
				expect(afterRebuild.operations[0]?.entries[0]?.symbol?.startLine).toBe(
					afterHelperRename.operations[0]?.entries[0]?.symbol?.startLine,
				);

				const revAfterRebuild = reverseLookupBindings({
					graph: rebuilt.graph,
					spec,
					bindings,
					target: "src/orders.ts:createOrder",
				});
				expect(revAfterRebuild.status).toBe("resolved");
				expect(revAfterRebuild.operations.map((o) => o.id)).toEqual(["orders.create"]);
				expect(revAfterRebuild.rules.map((r) => r.id)).toEqual(["orders.non-empty", "orders.audit-log"]);

				// Remove/rename the entry symbol: binding becomes missing with candidates.
				writeFileSync(
					join(dir, "src/orders.ts"),
					`
function verifyLineItems(count: number) { return count > 0; }
export function submitOrder(items: number) {
  return verifyLineItems(items);
}
`,
					"utf8",
				);
				rmSync(join(dir, "src/cancel.ts"));
				await rebuilt.sync();

				const afterRemoval = resolveBindings({ spec, bindings, graph: rebuilt.graph });
				const createOp = afterRemoval.operations.find((o) => o.operation.id === "orders.create");
				const cancelOp = afterRemoval.operations.find((o) => o.operation.id === "orders.cancel");

				expect(createOp?.status).toBe("missing");
				expect(createOp?.entries[0]?.reason).toContain('symbol "createOrder" not found in src/orders.ts');
				expect(createOp?.entries[0]?.candidates.map((c) => c.qualifiedName)).toContain("submitOrder");

				expect(cancelOp?.status).toBe("missing");
				expect(cancelOp?.entries[0]?.reason).toContain('file "src/cancel.ts" is not in the index');
			} finally {
				rebuilt.close();
			}
		} finally {
			// Safe even if already closed above.
			try {
				project.close();
			} catch {}
		}
	});

	test("supports PHP qualified symbols with :: separator", async () => {
		const dir = createTempProject("php-binding", {
			"src/Booking.php": `<?php
namespace App\\Rooms;

class Booking {
	public function create(int $gap): bool {
		return $gap >= 15;
	}
}
`,
		});
		const spec = mustSpec(`
version: 1
operations:
  - id: rooms.create
    title: Create booking
rules:
  - id: rooms.turnover
    title: Minimum turnover
    rationale: Need 15 minutes.
    operations: [rooms.create]
    examples:
      - name: 15 min allowed
        input: { gap: 15 }
        expected: { allowed: true }
`);
		const bindings = mustBindings(`
version: 1
bindings:
  - operation: rooms.create
    symbol: src/Booking.php:App\\Rooms\\Booking::create
`);

		const project = Project.open(dir, { create: true });
		try {
			await project.sync();
			const res = resolveBindings({ spec, bindings, graph: project.graph });
			expect(res.operations[0]?.status).toBe("bound");
			expect(res.operations[0]?.entries[0]?.symbol?.qualifiedName).toBe("App\\Rooms\\Booking::create");

			const rev = reverseLookupBindings({
				graph: project.graph,
				spec,
				bindings,
				target: "src/Booking.php:App\\Rooms\\Booking::create",
			});
			expect(rev.status).toBe("resolved");
			expect(rev.operations.map((o) => o.id)).toEqual(["rooms.create"]);
			expect(rev.rules.map((r) => r.id)).toEqual(["rooms.turnover"]);
		} finally {
			project.close();
		}
	});

	test("pilot: binds navigation.callers to real src/core/graph.ts:Graph.callers without source annotations", async () => {
		const dir = mkdtempSync(join(workRoot, "pilot-"));
		mkdirSync(join(dir, "src/core"), { recursive: true });
		copyFileSync(join(REPO_ROOT, "src/core/graph.ts"), join(dir, "src/core/graph.ts"));

		const specRes = validateSpecFile(PILOT_SPEC, "navigation-callers.yaml");
		expect(specRes.ok).toBe(true);
		const bindingsRes = validateBindingsFile(PILOT_BINDINGS, "navigation-callers.bindings.yaml");
		expect(bindingsRes.ok).toBe(true);
		if (!specRes.ok || !bindingsRes.ok) return;

		const graphSource = readFileSync(join(REPO_ROOT, "src/core/graph.ts"), "utf8");
		expect(graphSource).not.toContain("navigation.callers");

		const project = Project.open(dir, { create: true });
		try {
			await project.sync();
			const forward = await runSpec(["bindings", PILOT_SPEC, "--bindings", PILOT_BINDINGS, "--path", dir], {
				cwd: REPO_ROOT,
			});
			const forwardOut = Bun.stripANSI(forward.stdout);
			expect(forward.exitCode).toBe(0);
			expect(forwardOut).toContain("1 bound · 0 unbound · 0 missing · 0 ambiguous");
			expect(forwardOut).toContain("operation navigation.callers [bound]");
			expect(forwardOut).toContain("src/core/graph.ts:Graph.callers (method, src/core/graph.ts:");
			expect(forwardOut).toContain("static links only (no behavioral evidence)");

			const reverse = await runSpec(
				[
					"bindings",
					PILOT_SPEC,
					"--bindings",
					PILOT_BINDINGS,
					"--symbol",
					"src/core/graph.ts:Graph.callers",
					"--path",
					dir,
				],
				{ cwd: REPO_ROOT },
			);
			const reverseOut = Bun.stripANSI(reverse.stdout);
			expect(reverse.exitCode).toBe(0);
			expect(reverseOut).toContain("symbol: src/core/graph.ts:Graph.callers (method,");
			expect(reverseOut).toContain("navigation.callers — Query callers of a symbol");
			expect(reverseOut).toContain(
				"navigation.reexport-alias — Re-exported alias callers resolve to the original declaration",
			);
		} finally {
			project.close();
		}
	});
});
