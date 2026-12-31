import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { INDEX_DIR, Project } from "../src/core";
import { openDatabase, SCHEMA_VERSION } from "../src/core/db";
import { estimateTokens, formatAffected, formatCallees, formatFooter, formatImpact } from "../src/format";
import { type Args, getTool } from "../src/tools";

/** A small mixed repo exercising every resolution route the linker supports. */
const FILES: Record<string, string> = {
	"tsconfig.json": `{ "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["src/lib/*"] } } }`,
	"src/parcel.ts": `export class Parcel {
  weight() {
${"    // An item in the parcel.\n".repeat(80)}    return 42;
  }
}
export function parcelLabel() { return "${"x".repeat(4096)}"; }`,
	"src/wide.ts": `export const wideTable = "${"a".repeat(6000)}";
export const wideSmall = 1;`,
	"src/z.ts": `export const wideOther = 2;`,
	"src/long-line.ts": `export function longFirstLine() { const s = "${"b".repeat(6000)}";
  return s;
}`,
	"src/lib/db.ts": `
		export class Database {
			query(sql: string) { return sql; }
		}
		export function openDatabase(): Database { return new Database(); }`,
	"src/lib/index.ts": `export * from "./db";\nexport { format as fmt } from "./format";`,
	"src/lib/format.ts": `export function format(v: string) { return v.trim(); }`,
	"src/repo.ts": `
		import { Database, fmt } from "./lib";
		import { openDatabase } from "@lib/db";
		export class BaseRepo {
			constructor(protected readonly db: Database) {}
			log(msg: string) { return fmt(msg); }
		}
		export class UserRepo extends BaseRepo {
			find(id: string) {
				this.log(id);
				return this.db.query(id);
			}
		}
		export function makeRepo(): UserRepo {
			const db = openDatabase();
			db.query("warmup");
			return new UserRepo(db);
		}`,
	"src/app.tsx": `
		import { makeRepo } from "./repo";
		export function App() { return <Profile id="1" />; }
		function Profile(props: { id: string }) {
			const repo = makeRepo();
			return <div>{repo.find(props.id)}</div>;
		}`,
	"src/dto.ts": `
		export interface UserDto { id: string }
		export const UserStatus = { options: ["active"] };
		export function toUserDto(id: string): UserDto { return { id }; }`,
	"src/api.ts": `
		import { UserDto, UserStatus, toUserDto } from "./dto";
		export function listUsers(ids: string[]): UserDto[] {
			return ids.filter((id) => UserStatus.options.includes(id)).map(toUserDto);
		}`,
	"src/services.ts": `
		export class UserService { saveUser() {} }
		export class AuthService { logout() {} }
		export class Config { applySettings() {} }
		export class Workflow { runStep() {} getStage() { return new Workflow(); } }
		export class PluginA { install() {} }
		export class PluginB { install() {} }
		export class Rule { checkRule(v: string) { return v; } }
		export const makeRule = () => new Rule();`,
	"src/schema.ts": `
		import * as yup from "yup";
		export { z } from "zod";
		export { yup };`,
	"src/requires.ts": `
		import React, { View } from "react";
		import { UserService } from "./services";
		export function reqChain() { jest.mock("x", () => { const React = require("react"); return React.forwardRef(1).vanish(); }); }
		export function reqPlain() { const React = require("react"); React.vanish(); }
		export function reqUnimported() { const lib = require("lib"); lib.vanish(); lib.a().vanish(); }
		export function reqScoped() { const lib = require("@scope/lib/sub"); lib.a().vanish(); }
		export function reqBuiltin() { const fs = require("node:fs"); fs.a().vanish(); }
		export function reqDestructured() { const { View, Text: T } = require("react-native"); View.a().vanish(); T.vanish(); }
		export function reqBare() { const { vanish } = require("lib"); vanish(); }
		export function reqFactory() { const make = require("lib"); const x = make(); x.vanish(); }
		export function reqDi() { const { container } = require("lib"); container.resolve(UserService).saveUser(); }

		export function reqRelative() { const React = require("./services"); React.a().vanish(); React.vanish(); }
		export function reqTsAlias() { const React = require("@lib/db"); React.a().vanish(); React.vanish(); }
		export function reqAliasMiss() { const React = require("@lib/generated"); React.a().vanish(); React.vanish(); }
		export function reqBundlerAlias() { const a = require("@/db"); a.vanish(); const b = require("~/db"); b.vanish(); const c = require("#db"); c.vanish(); }
		export function reqDynamic(name: string) { const React = require(name); React.a().vanish(); }
		export function reqParam(require: Unknown) { const React = require("react"); React.a().vanish(); React.vanish(); }
		export function reqOuterLocal() { const require = loader(); return () => { const React = require("react"); React.a().vanish(); }; }
		export function reqRebound() { const React = require("react"); return (React: Unknown) => React.a().vanish(); }`,
	"src/create-require.ts": `
		import { createRequire } from "node:module";
		const require = createRequire(import.meta.url);
		export function reqCreated() { const React = require("react"); React.a().vanish(); }`,
	"src/module-names.ts": `
		export class Socket { hangUp() {} }
		export async function namedModule() { const module = await startUp(); module.hangUp(); }
		export async function namedOther() { const mod = await startUp(); mod.hangUp(); }`,
	"src/mixed.ts": `
		import { z } from "zod";
		export default z;
		export function localFromBarrel() { return {}; }`,
	"src/chains.ts": `
		import * as mixed from "./mixed";
		const mixedCjs = require("./mixed");
		export function mixedNamespace() { mixed.localFromBarrel().vanish(); }
		export function mixedRequire() { mixedCjs.localFromBarrel().vanish(); }
		import { inject, container, useContext, useMemo, useQueryClient, z } from "pkg";
		import * as ns from "pkg";
		import { UserService, AuthService, Config, Workflow, makeRule } from "./services";
		import { z as barrelZ, yup } from "./schema";
		const moduleClient = useQueryClient();
		const { document } = makeDom();

		export function packageChain(v: string) { z.string().min(1).brand(v); }
		export function globalChain() { new Date().getTime(); }
		export function dottedGlobal() { process.env.HOME.padStart(9); }
		export function packageValue() { const qc = useQueryClient(); qc.invalidateQueries(); }
		export function modulePackageValue() { moduleClient.invalidateQueries(); }
		export async function globalValue() { const res = await fetch("/"); res.arrayBuffer(); }
		export function barrelChain() { barrelZ.string().min(1); }
		export function barrelValue() { const v = barrelZ.string(); const w = barrelZ(); w.min(1); return v; }
		export function barrelNamespaceChain() { yup.string().min(1); }

		export function diChain() { container.resolve(UserService).saveUser(); }
		export function diValue() { const s = inject(UserService); s.saveUser(); }
		export class DiField { private svc = inject(UserService); run() { this.svc.saveUser(); } }
		export function hookChain() { useContext(AuthCtx).logout(); }
		export function hookValue() { const svc = useMemo(() => new AuthService(), []); svc.logout(); }
		export function ambiguousChain() { container.resolve(TOKEN).install(); }
		export function localFactory(v: string) { makeRule().checkRule(v); }
		export function unknownRoot() { mystery().vanish(); }

		export function castChain(raw: string) { (JSON.parse(raw) as Config).applySettings(); }
		export function castUnknown(raw: string) { (JSON.parse(raw) as Config).vanish(); }
		export function satisfiesUnknown(raw: string) { (JSON.parse(raw) satisfies Config).vanish(); }
		export function requireLocal() { require("./services").vanish(); }
		export function requireValue() { const lib = require("./services"); lib.vanish(); }
		export function commonJsExports() { module.exports.api.vanish(); }

		export function typedParam(process: Workflow) { process.getStage().runStep(); }
		export function shadowedChain(process: Unknown) { process.getStage().vanish(); }
		export function shadowedPlain(process: Unknown) { process.vanish(); }
		export function shadowedDotted(process: Unknown) { process.env.vanish(); }
		export function shadowedCall(fetch: () => void) { fetch(); }
		export function shadowedCallChain(Date: () => Unknown) { Date().vanish(); }
		export function shadowedImport(z: Unknown) { z.string().vanish(); }
		export function shadowedImportPlain(z: Unknown) { z.vanish(); }
		export function shadowedNamespace(ns: Unknown) { ns.vanish(); }
		export function shadowedFactory(useQueryClient: () => Unknown) { const qc = useQueryClient(); qc.vanish(); }
		export function shadowedDestructured({ a: { process }, ...document }: Unknown) { process.x().vanish(); document.x().vanish(); }
		export function shadowedLoop(list: Unknown[]) { for (const process of list) process.x().vanish(); }
		export function shadowedCatch() { try { f(); } catch (process) { process.x().vanish(); } }
		export function shadowedHoisted() { process.x().vanish(); if (1) { var process = 1; } function f() {} }
		export function shadowedClosure(process: Unknown) { return () => process.x().vanish(); }
		export function shadowedTopLevel() { document.x().vanish(); }

		export function siblingBlock() { { const process = 1; } process.memoryUsage().heapUsed.toFixed(); }
		export function typeOnlyParam(cb: (process: string) => void) { process.memoryUsage().heapUsed.toFixed(); }`,
	"src/models/account.ts": `export class Account { close() {} }`,
	"src/models/index.ts": `import { Account } from "./account";\nexport { Account, Account as Acct };`,
	"src/accounts.ts": `
		import { Acct } from "./models";
		export function openAccount(): Acct { return new Acct(); }`,
	"php/Models/User.php": `<?php
		namespace App\\Models;
		class User extends Model {
			public static function findByEmail(string $email): ?self { return static::where($email); }
			public function save(): bool { return true; }
		}`,
	"php/Services/Signup.php": `<?php
		namespace App\\Services;
		use App\\Models\\User;
		use Psr\\Log\\LoggerInterface;
		class Signup {
			public function __construct(private LoggerInterface $logger, private Mailer $mailer) {}
			public function register(string $email): User {
				$found = User::findByEmail($email);
				$user = new User();
				$user->save();
				$this->mailer->welcome($user);
				$this->logger->info("registered");
				return $user;
			}
		}`,
	"php/Services/Mailer.php": `<?php
		namespace App\\Services;
		class Mailer { public function welcome($user): void { helper(); } }
		function helper() {}`,
	"src/billing.ts": `
		export function topLevelSeed() {}
		export function bootBilling() {}
		export function seedSuite() {}
		export function chargeCard() {}
		export function refundCard() {}
		export function auditLedger() {}
		export function settlePayment() {}
		export function dynamicTarget() {}
		export function nestedDynamicTarget() {}
		export function vitestTarget() {}
		export class BillingGateway {
			uniqueGatewayCharge() { return true; }
		}`,
	"src/billing-consumer.ts": `
		import { settlePayment } from "./billing";
		export function checkout() { return settlePayment(); }
		export function untypedCheckout(gateway: any) { return gateway.uniqueGatewayCharge(); }`,
	"src/isolated.ts": `
		export function isolatedHelper() { return 42; }`,
	"src/store.ts": `
		export class Store {
			persistOrder(id: string) { return id; }
			commitOrder(id: string) { return id; }
		}`,
	"src/store-use.ts": `
		export function save(store) { return store.persistOrder("1"); }
		export function outer() { return save(null); }`,
	"src/store-mixed.ts": `
		import { Store } from "./store";
		export function commitExact(store: Store) { return store.commitOrder("1"); }
		export function commitBoth(store, typed: Store) {
			store.commitOrder("1");
			return commitExact(typed);
		}
		export function commitCaller(store, typed: Store) {
			return commitBoth(store, typed);
		}`,
	"test/billing.test.ts": `
		import { beforeAll, describe, it, test } from "bun:test";
		import {
			auditLedger,
			bootBilling,
			chargeCard,
			dynamicTarget,
			nestedDynamicTarget,
			refundCard,
			seedSuite,
			topLevelSeed,
		} from "../src/billing";

		topLevelSeed();

		function runAudit() { return auditLedger(); }

		beforeAll(() => {
			bootBilling();
		});

		const generated = "case-1";

		describe("billing", () => {
			beforeAll(() => {
				seedSuite();
			});

			describe("charge", () => {
				test("handles edge", () => {
					chargeCard();
				});
			});

			describe("refund", () => {
				it("handles edge", () => {
					refundCard();
				});
				test("audits via helper", () => {
					runAudit();
				});
			});

			test(generated, () => {
				nestedDynamicTarget();
			});
		});

		// A suite named after an imported function must never shadow it during linking.
		describe("chargeCard", () => {});

		test(generated, () => {
			dynamicTarget();
		});`,
	"test/legacy.test.ts": `
		import { beforeAll, describe, it } from "vitest";
		import { vitestTarget } from "../src/billing";

		describe("legacy suite", () => {
			beforeAll(() => {
				vitestTarget();
			});
			it("exercises target", () => {
				vitestTarget();
			});
		});`,
	"node_modules/dep/index.js": "export function ignored() {}",
};

let root: string;
let project: Project;

const write = (path: string, content: string) => {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), content);
};

const callerNames = (symbol: string) => {
	const target = project.graph.lookup(symbol).symbol;
	if (!target) throw new Error(`no symbol ${symbol}`);
	return project.graph.callers(target).map((e) => `${e.symbol?.qualifiedName ?? "<file>"}:${e.resolution}`);
};

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "astrograph-test-"));
	for (const [path, content] of Object.entries(FILES)) write(path, content);
	project = Project.open(root, { create: true });
	await project.sync();
});

afterAll(() => {
	project.close();
	rmSync(root, { recursive: true, force: true });
});

describe("indexing", () => {
	test("indexes source files and skips default excludes", () => {
		const paths = project.graph.files().map((f) => f.path);
		expect(paths).toContain("src/repo.ts");
		expect(paths).toContain("php/Models/User.php");
		expect(paths.some((p) => p.startsWith("node_modules/"))).toBe(false);
	});

	test("a second sync with no changes does nothing", async () => {
		const result = await project.sync();
		expect(result.added + result.modified + result.removed).toBe(0);
	});
});

describe("JS/TS resolution", () => {
	test("barrel re-exports and aliased re-exports", () => {
		expect(callerNames("format")).toEqual(["BaseRepo.log:exact"]);
	});

	test("barrels that import a name and export it locally", () => {
		expect(callerNames("Account")).toEqual(["openAccount:exact", "openAccount:exact"]);
	});

	test("tsconfig paths", () => {
		expect(callerNames("openDatabase")).toEqual(["makeRepo:exact"]);
	});

	test("this-calls walk the parent class chain", () => {
		expect(callerNames("BaseRepo.log")).toEqual(["UserRepo.find:exact"]);
	});

	test("typed parameter properties, return types and new", () => {
		expect(callerNames("Database.query").sort()).toEqual(["UserRepo.find:exact", "makeRepo:exact"]);
		expect(callerNames("UserRepo.find")).toEqual(["Profile:exact"]);
		// `makeRepo(): UserRepo` and `new UserRepo(db)`.
		expect(callerNames("UserRepo")).toEqual(["makeRepo:exact", "makeRepo:exact"]);
	});

	test("type annotations and value uses are references", () => {
		expect(callerNames("UserDto").sort()).toEqual(["listUsers:exact", "toUserDto:exact"]);
		expect(callerNames("UserStatus")).toEqual(["listUsers:exact"]);
		expect(callerNames("toUserDto")).toEqual(["listUsers:exact"]);
		const listUsers = project.graph.lookup("listUsers").symbol;
		if (!listUsers) throw new Error("no listUsers");
		// Callees are what a symbol calls and uses; the types it mentions are left out.
		expect(project.graph.callees(listUsers).map((e) => e.symbol?.name)).toEqual(["UserStatus", "toUserDto"]);
	});

	/** `name:resolution[ target]` of each call in a function of src/chains.ts, bindings excluded. */
	const outcome = (fn: string, ...names: string[]) => {
		const symbol = project.graph.lookup(fn).symbol;
		if (!symbol) throw new Error(`no symbol ${fn}`);
		// Per reference: `callees` merges the calls of one symbol to the same name.
		const rows = project.db
			.query<{ name: string; resolution: string; target: string | null }, [number]>(
				`SELECT r.name, r.resolution, t.qualified_name AS target FROM refs r
				 LEFT JOIN symbols t ON t.id = r.target_id WHERE r.from_id = ? ORDER BY r.id`,
			)
			.all(symbol.id);
		return rows
			.filter((r) => names.includes(r.name))
			.map((r) => (r.target ? `${r.resolution} ${r.target}` : r.resolution));
	};

	test.each([
		["packageChain", "brand"],
		["globalChain", "getTime"],
		["dottedGlobal", "padStart"],
		["packageValue", "invalidateQueries"],
		["modulePackageValue", "invalidateQueries"],
		["globalValue", "arrayBuffer"],
		["barrelChain", "min"],
		["barrelValue", "min"],
		["barrelNamespaceChain", "min"],
		["siblingBlock", "toFixed"],
		["typeOnlyParam", "toFixed"],
		["reqChain", "vanish"],
		["reqPlain", "vanish"],
		["reqUnimported", "vanish"],
		["reqScoped", "vanish"],
		["reqBuiltin", "vanish"],
		["reqDestructured", "vanish"],
		["reqBare", "vanish"],
		["reqFactory", "vanish"],
	])("a package or global root is external: %s", (fn, name) => {
		expect(new Set(outcome(fn, name))).toEqual(new Set(["external"]));
	});

	test.each([
		["diChain", "saveUser", "inferred UserService.saveUser"],
		["diValue", "saveUser", "inferred UserService.saveUser"],
		["DiField.run", "saveUser", "inferred UserService.saveUser"],
		["hookChain", "logout", "inferred AuthService.logout"],
		["hookValue", "logout", "inferred AuthService.logout"],
		["ambiguousChain", "install", "ambiguous"],
		["localFactory", "checkRule", "inferred Rule.checkRule"],
		["castChain", "applySettings", "inferred Config.applySettings"],
		["typedParam", "runStep", "inferred Workflow.runStep"],
		["typedParam", "getStage", "exact Workflow.getStage"],
		["reqDi", "saveUser", "inferred UserService.saveUser"],
	])("a package call that may return a project object keeps its edge: %s.%s", (fn, name, expected) => {
		expect(outcome(fn, name)).toEqual([expected]);
	});

	test.each([
		"unknownRoot",
		"castUnknown",
		"satisfiesUnknown",
		"mixedNamespace",
		"mixedRequire",
		"requireLocal",
		"requireValue",
		"commonJsExports",
		"reqRelative",
		"reqTsAlias",
		"reqAliasMiss",
		"reqBundlerAlias",
		"reqDynamic",
		"reqParam",
		"reqOuterLocal",
		"reqRebound",
		"reqCreated",
		"shadowedChain",
		"shadowedPlain",
		"shadowedDotted",
		"shadowedCallChain",
		"shadowedImport",
		"shadowedImportPlain",
		"shadowedNamespace",
		"shadowedFactory",
		"shadowedDestructured",
		"shadowedLoop",
		"shadowedCatch",
		"shadowedHoisted",
		"shadowedClosure",
		"shadowedTopLevel",
	])("a cast, require, local or unknown root is not called external: %s", (fn) => {
		expect(new Set(outcome(fn, "vanish"))).toEqual(new Set(["unresolved"]));
	});

	test("an untyped local is matched by method name whatever it is called", () => {
		expect(outcome("namedOther", "hangUp")).toEqual(["inferred Socket.hangUp"]);
		expect(outcome("namedModule", "hangUp")).toEqual(outcome("namedOther", "hangUp"));
	});

	test("a bare call to a parameter named like a global is not the global", () => {
		expect(outcome("shadowedCall", "fetch")).toEqual(["unresolved"]);
	});

	test("JSX renders are references", () => {
		expect(callerNames("Profile")).toEqual(["App:exact"]);
	});
});

describe("PHP resolution", () => {
	test("static calls and new through use imports", () => {
		expect(callerNames("App\\Models\\User::findByEmail")).toEqual(["App\\Services\\Signup::register:exact"]);
		expect(callerNames("App\\Models\\User")).toEqual(["App\\Services\\Signup::register:exact"]);
	});

	test("typed locals and promoted properties", () => {
		expect(callerNames("App\\Models\\User::save")).toEqual(["App\\Services\\Signup::register:exact"]);
		expect(callerNames("Mailer::welcome")).toEqual(["App\\Services\\Signup::register:exact"]);
	});

	test("namespaced function falls back correctly", () => {
		expect(callerNames("App\\Services\\helper")).toEqual(["App\\Services\\Mailer::welcome:exact"]);
	});

	test("calls into libraries are external, not guesses", () => {
		const register = project.graph.lookup("Signup::register").symbol;
		if (!register) throw new Error("missing register");
		const external = project.graph
			.callees(register, { includeExternal: true })
			.filter((e) => e.resolution === "external")
			.map((e) => e.name);
		expect(external).toContain("info");
	});
});

describe("queries", () => {
	test("impact includes transitive dependents", () => {
		const query = project.graph.lookup("Database.query").symbol;
		if (!query) throw new Error("missing query");
		const entries = project.graph.impact(query, 3);
		const names = entries.map((e) => e.symbol.qualifiedName);
		expect(names).toContain("UserRepo.find");
		expect(names).toContain("Profile");
		expect(names).toContain("App");
		expect(entries.every((e) => e.resolution === "exact")).toBe(true);

		const text = run("impact", { symbol: "Database.query", depth: 3 });
		expect(text).not.toContain("[inferred]");
	});

	test("impact tags entries reachable only through inferred paths and explains the tag once", () => {
		const persist = project.graph.lookup("Store.persistOrder").symbol;
		if (!persist) throw new Error("missing Store.persistOrder");
		expect(project.graph.impact(persist, 2).map((e) => `${e.symbol.qualifiedName}@${e.depth}:${e.resolution}`)).toEqual(
			["save@1:inferred", "outer@2:inferred"],
		);

		const text = run("impact", { symbol: "Store.persistOrder", depth: 2 });
		expect(text).toMatch(/function save\s+#\d+\s+\[inferred\]/);
		expect(text).toMatch(/function outer\s+#\d+\s+\[inferred\]/);
		const note = "[inferred] = matched by a unique method name; the receiver's type was not known.";
		expect(text.split(note)).toHaveLength(2);
	});

	test("impact clears inferred when a longer exact path reaches the symbol within depth, keeping shortest depth", () => {
		const commit = project.graph.lookup("Store.commitOrder").symbol;
		if (!commit) throw new Error("missing Store.commitOrder");

		const byKey = (depth: number) =>
			project.graph
				.impact(commit, depth)
				.map((e) => `${e.symbol.qualifiedName}@${e.depth}:${e.resolution}`)
				.sort();

		// At depth 1: commitExact is exact; commitBoth only has the depth-1 inferred edge.
		expect(byKey(1)).toEqual(["commitBoth@1:inferred", "commitExact@1:exact"]);

		// At depth 2: commitBoth now has an exact path of length 2 (via commitExact),
		// stays at shortest depth 1, and is untagged; commitCaller's exact path is length 3 (> 2).
		expect(byKey(2)).toEqual(["commitBoth@1:exact", "commitCaller@2:inferred", "commitExact@1:exact"]);

		const d2Text = run("impact", { symbol: "Store.commitOrder", depth: 2 });
		expect(d2Text).toMatch(/direct\s+src\/store-mixed\.ts[\s\S]*function commitBoth\s+#\d+(?!\s+\[inferred\])/);
		expect(d2Text).toMatch(/depth 2\s+src\/store-mixed\.ts[\s\S]*function commitCaller\s+#\d+\s+\[inferred\]/);
		expect(d2Text).toContain("[inferred] = matched by a unique method name; the receiver's type was not known.");

		// At depth 3: commitCaller now has a length-3 exact path, stays at depth 2, and has no tag or note.
		expect(byKey(3)).toEqual(["commitBoth@1:exact", "commitCaller@2:exact", "commitExact@1:exact"]);
		const d3Text = run("impact", { symbol: "Store.commitOrder", depth: 3 });
		expect(d3Text).not.toContain("[inferred]");
	});

	test("impact shows the inferred note only when a tag is on the page and fits the budget", () => {
		const note = "[inferred] = matched by a unique method name; the receiver's type was not known.";

		// Page 1 shows only the two exact depth-1 entries; the inferred depth-2 entry is on page 2.
		const page1 = run("impact", { symbol: "Store.commitOrder", depth: 2, limit: 2, offset: 0 });
		expect(page1).toContain("commitExact");
		expect(page1).toContain("commitBoth");
		expect(page1).not.toContain("[inferred]");
		expect(page1).toContain("continue with offset=2");

		const page2 = run("impact", { symbol: "Store.commitOrder", depth: 2, limit: 2, offset: 2 });
		expect(page2).toMatch(/function commitCaller\s+#\d+\s+\[inferred\]/);
		expect(page2).toContain(note);

		// Tight budget where a tagged entry fits: the note still fits within maxTokens.
		const tight = run("impact", { symbol: "Store.persistOrder", depth: 2, maxTokens: 90 });
		expect(tight).toMatch(/function save\s+#\d+\s+\[inferred\]/);
		expect(tight).toContain("… 1 more");
		expect(tight).toContain(note);
		expect(estimateTokens(tight)).toBeLessThanOrEqual(90);

		// Tiny budget where no entry fits: neither tag nor note appears.
		const tiny = run("impact", { symbol: "Store.persistOrder", depth: 2, maxTokens: 55 });
		expect(tiny).toContain("2 more (none shown)");
		expect(tiny).not.toContain("[inferred]");
	});

	test("trace includes the outbound line on a single hop", () => {
		const from = project.graph.lookup("UserRepo.find").symbol;
		const to = project.graph.lookup("Database.query").symbol;
		if (!from || !to) throw new Error("missing symbols");
		expect(project.graph.trace(from, to)).toEqual([
			{ symbol: from, line: 11 },
			{ symbol: to, line: null },
		]);
	});

	test("trace keeps each reference in its own file and stops at the destination", () => {
		const from = project.graph.lookup("App").symbol;
		const to = project.graph.lookup("openDatabase").symbol;
		if (!from || !to) throw new Error("missing symbols");
		const path = project.graph.trace(from, to)?.map(({ symbol, line }) => [symbol.qualifiedName, symbol.path, line]);
		expect(path).toEqual([
			["App", "src/app.tsx", 3],
			["Profile", "src/app.tsx", 5],
			["makeRepo", "src/repo.ts", 15],
			["openDatabase", "src/lib/db.ts", null],
		]);
	});

	test("trace shows reference locations only on outgoing steps", () => {
		const lines = run("trace", { from: "App", to: "Database.query" }).split("\n");
		expect(lines[1]).toContain("function App");
		expect(lines[1]).toContain("→ next at src/app.tsx:3");
		expect(lines.at(-1)).toContain("method Database.query");
		expect(lines.at(-1)).not.toContain("→");
	});

	test("trace names the member contributing a class reference", () => {
		const text = run("trace", { from: "UserRepo", to: "Database.query" });
		expect(text).toContain("Static reference path from UserRepo to Database.query (1 hop(s))");
		expect(text).toContain("via UserRepo.find at src/repo.ts:11");
	});

	test("trace reports a missing path", () => {
		expect(run("trace", { from: "Database.query", to: "App" })).toBe(
			"No reference path from Database.query to App within 6 hops.",
		);
	});

	test("lookup accepts path:name and #id", () => {
		const byPath = project.graph.lookup("src/lib/db.ts:Database").symbol;
		expect(byPath?.kind).toBe("class");
		expect(project.graph.lookup(`#${byPath?.id}`).symbol?.id).toBe(byPath?.id);
	});

	test("tools render text, including not-found hints", () => {
		const callers = getTool("callers");
		expect(callers?.run(project.graph, { symbol: "openDatabase" })).toContain("makeRepo");
		expect(callers?.run(project.graph, { symbol: "nopeNothing" })).toContain('No symbol matches "nopeNothing"');
		const context = getTool("context")?.run(project.graph, { task: "how does UserRepo find users" });
		expect(context).toContain("UserRepo.find");
	});
});

const run = (tool: string, args: Args) => {
	const t = getTool(tool);
	if (!t) throw new Error(`no tool ${tool}`);
	return t.run(project.graph, args);
};

describe("outline", () => {
	test("a file: signatures and line ranges, members nested, no bodies", () => {
		const text = run("outline", { target: "src/lib/db.ts" });
		expect(text).toContain("src/lib/db.ts");
		expect(text).toMatch(/class\s+export class Database/);
		expect(text).toMatch(/\n {4}\d+\s+method\s+query\(sql: string\)/);
		expect(text).not.toContain("return sql");
	});

	test("a unique path suffix resolves to the file", () => {
		expect(run("outline", { target: "repo.ts" })).toContain("src/repo.ts");
	});

	test("a directory lists top-level symbols of every file under it", () => {
		const text = run("outline", { target: "src/lib" });
		expect(text).toContain("3 files under");
		expect(text).toContain("function  export function format");
		expect(text).toContain("members hidden");
	});

	test("a class outlines its members", () => {
		const text = run("outline", { target: "UserRepo" });
		expect(text).toContain("method    find(id: string)");
	});
});

describe("budgets", () => {
	test("context accounts for every symbol even when the last source line cannot fit", () => {
		const task = "parcel weight";
		for (const includeCode of [true, false]) {
			for (const maxTokens of [240, 650, 4000]) {
				const text = run("context", { task, includeCode, maxTokens });
				expect(text).toContain("3 symbol(s)");
				expect(text.match(/^## .+$/gm)).toHaveLength(3);
				expect(text).toContain("## class Parcel ");
				expect(text).toContain("## method Parcel.weight ");
				expect(text).toContain("## function parcelLabel ");
				expect(estimateTokens(text)).toBeLessThanOrEqual(maxTokens);
				if (includeCode && maxTokens === 650) expect(text).toMatch(/… lines \d+-\d+ not shown \(budget\)/);
				if (includeCode && maxTokens === 4000) {
					expect(text.split("x".repeat(4096))).toHaveLength(2);
				} else {
					expect(text).toContain("signature: export function parcelLabel()");
					expect(text).not.toContain("x".repeat(32));
				}
			}
		}
		const tiny = run("context", { task, maxTokens: 90 });
		expect(tiny.match(/^## .+$/gm)).toHaveLength(1);
		expect(tiny).toContain("raise maxTokens");
		expect(tiny).toContain("… and 2 more");
	});

	test("explore accounts for every selected symbol and keeps file headers when a line exceeds the budget", () => {
		const selected = project.graph.explore({ query: "wide", maxFiles: 12 });
		const pathByName = new Map(selected.flatMap((f) => f.blocks.map((b) => [b.symbol.qualifiedName, f.path])));
		const total = pathByName.size;
		expect(total).toBe(3);

		for (const maxTokens of [80, 110, 200, 400, 1500, 2000, 4000]) {
			const text = run("explore", { query: "wide", maxTokens });
			const skipMatch = /\n\n(\d+) more matching symbol\(s\) without source[^\n]*\n([\s\S]*)$/.exec(text);
			const body = skipMatch ? text.slice(0, skipMatch.index) : text;

			// Every shown symbol must appear under its own file's header.
			const shownNames: string[] = [];
			let currentFile: string | undefined;
			let inFence = false;
			for (const line of body.split("\n")) {
				if (line.startsWith("```")) {
					inFence = !inFence;
					continue;
				}
				if (inFence) continue;
				if (line.startsWith("# ")) {
					currentFile = line.slice(2);
					continue;
				}
				const sym = /^(?:constant|function|class|method|interface|type|property|enum) (\S+) {2}#\d+$/.exec(line);
				if (sym?.[1]) {
					expect(currentFile).toBe(pathByName.get(sym[1]));
					shownNames.push(sym[1]);
				}
			}

			const listedNames: string[] = [];
			let counted = 0;
			if (skipMatch) {
				const tail = skipMatch[2] ?? "";
				for (const line of tail.split("\n")) {
					const more = /^ {2}… and (\d+) more$/.exec(line);
					if (more?.[1]) {
						counted = Number(more[1]);
						continue;
					}
					const sym = /^ {2}(?:constant|function|class|method|interface|type|property|enum) (\S+) {2}/.exec(line);
					if (sym?.[1]) listedNames.push(sym[1]);
				}
				expect(listedNames.length + counted).toBe(Number(skipMatch[1]));
			}

			expect(new Set([...shownNames, ...listedNames]).size).toBe(shownNames.length + listedNames.length);
			expect(shownNames.length + listedNames.length + counted).toBe(total);
			expect(estimateTokens(text)).toBeLessThanOrEqual(maxTokens);

			if (maxTokens === 400 || maxTokens === 1500) {
				expect(shownNames).toContain("wideSmall");
				expect(shownNames).not.toContain("wideTable");
				expect(listedNames).toContain("wideTable");
				expect(text).not.toContain("a".repeat(32));
			}
			if (maxTokens >= 2000) {
				expect(shownNames).toHaveLength(total);
				expect(listedNames).toHaveLength(0);
				expect(counted).toBe(0);
				expect(text).toContain("a".repeat(6000));
			}
		}
	});

	test("node --include-code stays within maxTokens and names missing lines when the first line is too long", () => {
		for (const maxTokens of [200, 400, 1500]) {
			const single = run("node", { symbol: "wideTable", includeCode: true, maxTokens });
			expect(estimateTokens(single)).toBeLessThanOrEqual(maxTokens);
			expect(single).toContain("… lines 1-1 not shown (budget); read them directly or raise maxTokens");
			expect(single).not.toContain("a".repeat(200));

			const multi = run("node", { symbol: "longFirstLine", includeCode: true, maxTokens });
			expect(estimateTokens(multi)).toBeLessThanOrEqual(maxTokens);
			expect(multi).toContain("… lines 1-3 not shown (budget); read them directly or raise maxTokens");
			expect(multi).not.toContain("b".repeat(200));
		}

		for (const maxTokens of [2000, 4000]) {
			const single = run("node", { symbol: "wideTable", includeCode: true, maxTokens });
			expect(estimateTokens(single)).toBeLessThanOrEqual(maxTokens);
			expect(single).toContain("a".repeat(6000));
			expect(single).not.toContain("not shown (budget)");

			const multi = run("node", { symbol: "longFirstLine", includeCode: true, maxTokens });
			expect(estimateTokens(multi)).toBeLessThanOrEqual(maxTokens);
			expect(multi).toContain("b".repeat(6000));
			expect(multi).not.toContain("not shown (budget)");
		}
	});

	test("lists say what was cut and how to continue", () => {
		const text = run("callers", { symbol: "Database.query", limit: 1 });
		expect(text).toContain("… 1 more (showing 1–1 of 2); continue with offset=1");
		const second = run("callers", { symbol: "Database.query", limit: 1, offset: 1 });
		expect(second).toContain("makeRepo");
		expect(second).not.toContain("more");
	});

	test("answers stay near their maxTokens", () => {
		for (const [tool, args] of [
			["context", { task: "repo database query users" }],
			["explore", { query: "UserRepo Database makeRepo" }],
			["outline", { target: "src" }],
		] as const) {
			const text = run(tool, { ...args, maxTokens: 150 });
			expect(estimateTokens(text)).toBeLessThan(150 * 1.5);
		}
	});

	test("source is line-numbered and a cut says which lines are missing", () => {
		const full = run("node", { symbol: "UserRepo", includeCode: true });
		expect(full).toMatch(/\n\s*\d+│ {2}find\(id: string\)|\n\s*\d+│\s+find\(id: string\)/);
		const cut = run("node", { symbol: "UserRepo", includeCode: true, maxTokens: 90 });
		expect(cut).toMatch(/… lines \d+-\d+ not shown \(budget\)/);
	});

	test("the MCP footer reports the answer's token cost", () => {
		const footer = formatFooter("x".repeat(4000), project.graph.status());
		expect(footer).toContain("≈1.0k tokens");
		expect(footer).toContain("files indexed");
	});
});

describe("incremental sync", () => {
	test("new, changed and deleted files update the graph", async () => {
		write("src/extra.ts", `import { format } from "./lib/format";\nexport const shout = (v: string) => format(v);`);
		let result = await project.sync();
		expect(result.added).toBe(1);
		expect(callerNames("format").sort()).toEqual(["BaseRepo.log:exact", "shout:exact"]);

		write("src/extra.ts", "export const shout = (v: string) => v;");
		result = await project.sync();
		expect(result.modified).toBe(1);
		expect(callerNames("format")).toEqual(["BaseRepo.log:exact"]);

		unlinkSync(join(root, "src/extra.ts"));
		result = await project.sync();
		expect(result.removed).toBe(1);
		expect(project.graph.lookup("shout").symbol).toBeUndefined();
	});
});

describe("interrupted and simultaneous syncs", () => {
	const FIRST = {
		"a.ts": "export function a() {}\n",
		"b.ts": 'import { a } from "./a";\nexport function b() { a(); }\n',
		"old.ts": 'import { a } from "./a";\nexport function old() { a(); }\n',
	};
	async function inProject(files: Record<string, string>, body: (root: string) => Promise<void>) {
		const root = mkdtempSync(join(tmpdir(), "astrograph-sync-"));
		try {
			for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content);
			await body(root);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}
	const callersOfA = (p: Project) => {
		const target = p.graph.lookup("a").symbol;
		if (!target) throw new Error("a is not indexed");
		return p.graph
			.callers(target)
			.map((e) => `${e.symbol?.name}:${e.resolution}`)
			.sort();
	};

	test("a sync that stopped before linking is finished by the next one", async () => {
		await inProject(FIRST, async (root) => {
			const stopped = Project.open(root, { create: true });
			const stop = () => {
				throw new Error("stopped");
			};
			await expect(stopped.sync({ onProgress: stop })).rejects.toThrow("stopped");
			stopped.close();

			const next = Project.open(root);
			expect((await next.sync()).unchanged).toBe(3);
			expect(callersOfA(next)).toEqual(["b:exact", "old:exact"]);

			// Linked now: a sync without changes leaves the references alone.
			next.db.exec("UPDATE refs SET resolution = 'untouched', target_id = NULL");
			await next.sync();
			expect(next.db.query("SELECT DISTINCT resolution FROM refs").all()).toEqual([{ resolution: "untouched" }]);
			next.close();
		});
	});

	test("simultaneous syncs index every file once", async () => {
		await inProject(FIRST, async (root) => {
			const projects = Array.from({ length: 3 }, () => Project.open(root, { create: true }));
			await Promise.all(projects.map((p) => p.sync()));
			for (const p of projects) expect(callersOfA(p)).toEqual(["b:exact", "old:exact"]);

			rmSync(join(root, "old.ts"));
			writeFileSync(join(root, "b.ts"), 'import { a } from "./a";\nexport function renamed() { a(); }\n');
			writeFileSync(join(root, "c.ts"), 'import { a } from "./a";\nexport function c() { a(); }\n');
			await Promise.all(projects.map((p) => p.sync()));
			for (const p of projects) {
				expect(p.db.query("SELECT path FROM files ORDER BY path").values().flat()).toEqual(["a.ts", "b.ts", "c.ts"]);
				expect(callersOfA(p)).toEqual(["c:exact", "renamed:exact"]);
				p.close();
			}
		});
	});
});

describe("opening an index that another process is using", () => {
	/** Runs `begin` on the index in another process, opens it here, and runs `end` there 300 ms later. */
	async function openDuring(begin: string, end: string, existing: boolean) {
		const dir = mkdtempSync(join(tmpdir(), "astrograph-locked-"));
		try {
			const path = join(dir, "graph.db");
			if (existing) openDatabase(path).close();
			const other = `
				const db = new (require("bun:sqlite").Database)(process.argv[1], { create: true });
				db.exec("PRAGMA journal_mode = WAL");
				db.exec(process.argv[2]);
				console.log("ready");
				setTimeout(() => { db.exec(process.argv[3]); db.close(); }, 300);`;
			const child = Bun.spawn(["bun", "-e", other, path, begin, end], { stdout: "pipe", stderr: "inherit" });
			await child.stdout.getReader().read();
			const db = openDatabase(path);
			try {
				expect(await child.exited).toBe(0);
				return db.query<{ key: string; value: string }, []>("SELECT key, value FROM meta ORDER BY key").all();
			} finally {
				db.close();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
	const version = { key: "schema_version", value: SCHEMA_VERSION };

	test("waits for its lock", async () => {
		const begin = "PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE";
		expect(await openDuring(begin, "COMMIT", true)).toEqual([version]);
	});

	test("keeps an index that is still being created", async () => {
		const create = `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			INSERT INTO meta VALUES ('by', 'other'), ('schema_version', '${SCHEMA_VERSION}'); COMMIT`;
		expect(await openDuring("BEGIN IMMEDIATE", create, false)).toEqual([{ key: "by", value: "other" }, version]);
	});
});

describe("named tests, shared setup and fallbacks", () => {
	test("direct references resolve back to distinguishable named test cases", () => {
		expect(callerNames("chargeCard")).toEqual(["billing > charge > handles edge:exact"]);
		expect(callerNames("refundCard")).toEqual(["billing > refund > handles edge:exact"]);

		const charge = project.graph.lookup("chargeCard").symbol;
		const refund = project.graph.lookup("refundCard").symbol;
		if (!charge || !refund) throw new Error("missing billing symbols");

		const chargeImpact = project.graph.testImpact(charge);
		expect(chargeImpact.tests.map((t) => t.test.qualifiedName)).toEqual(["billing > charge > handles edge"]);
		expect(chargeImpact.tests[0]?.suitePath).toEqual(["billing", "charge"]);
		expect(chargeImpact.tests[0]?.depth).toBe(1);

		const refundImpact = project.graph.testImpact(refund);
		expect(refundImpact.tests.map((t) => t.test.qualifiedName)).toEqual(["billing > refund > handles edge"]);
		expect(refundImpact.tests[0]?.suitePath).toEqual(["billing", "refund"]);
		expect(chargeImpact.tests[0]?.test.id).not.toBe(refundImpact.tests[0]?.test.id);
	});

	test("helper calls connect transitively to named test cases", () => {
		const audit = project.graph.lookup("auditLedger").symbol;
		if (!audit) throw new Error("missing auditLedger");

		const impact = project.graph.testImpact(audit, 3);
		expect(impact.tests.map((t) => ({ name: t.test.qualifiedName, depth: t.depth, res: t.resolution }))).toEqual([
			{ name: "billing > refund > audits via helper", depth: 2, res: "exact" },
		]);
	});

	test("beforeAll and top-level setup stay visible as shared setup without asserting every test ran them", () => {
		const topLevel = project.graph.lookup("topLevelSeed").symbol;
		const boot = project.graph.lookup("bootBilling").symbol;
		const seed = project.graph.lookup("seedSuite").symbol;
		if (!topLevel || !boot || !seed) throw new Error("missing setup symbols");

		expect(callerNames("bootBilling")).toEqual(["beforeAll:exact"]);
		expect(callerNames("seedSuite")).toEqual(["billing > beforeAll:exact"]);

		const topImpact = project.graph.testImpact(topLevel);
		expect(topImpact.tests).toEqual([]);
		expect(topImpact.sharedSetup).toHaveLength(1);
		expect(topImpact.sharedSetup[0]?.hook).toBeNull();
		expect(topImpact.sharedSetup[0]?.path).toBe("test/billing.test.ts");
		expect(topImpact.sharedSetup[0]?.scope).toBe("file");
		expect(topImpact.sharedSetup[0]?.candidateTests.map((t) => t.qualifiedName)).toEqual([
			"billing > charge > handles edge",
			"billing > refund > handles edge",
			"billing > refund > audits via helper",
		]);

		const bootImpact = project.graph.testImpact(boot);
		expect(bootImpact.tests).toEqual([]);
		expect(bootImpact.sharedSetup).toHaveLength(1);
		expect(bootImpact.sharedSetup[0]?.hook?.qualifiedName).toBe("beforeAll");
		expect(bootImpact.sharedSetup[0]?.scope).toBe("file");
		expect(bootImpact.sharedSetup[0]?.candidateTests.map((t) => t.qualifiedName)).toEqual([
			"billing > charge > handles edge",
			"billing > refund > handles edge",
			"billing > refund > audits via helper",
		]);

		const seedImpact = project.graph.testImpact(seed);
		expect(seedImpact.tests).toEqual([]);
		expect(seedImpact.sharedSetup).toHaveLength(1);
		expect(seedImpact.sharedSetup[0]?.hook?.qualifiedName).toBe("billing > beforeAll");
		expect(seedImpact.sharedSetup[0]?.scope).toBe("suite");
		expect(seedImpact.sharedSetup[0]?.suite?.qualifiedName).toBe("billing");

		const cases = project.graph.testCases("test/billing.test.ts");
		expect(cases).toHaveLength(3);
		expect(cases[0]?.sharedSetup.map((h) => h.qualifiedName)).toEqual(["beforeAll", "billing > beforeAll"]);
	});

	test("dynamic names and unsupported runners report explicit fallbacks", () => {
		const dyn = project.graph.lookup("dynamicTarget").symbol;
		const nestedDyn = project.graph.lookup("nestedDynamicTarget").symbol;
		const vitest = project.graph.lookup("vitestTarget").symbol;
		if (!dyn || !nestedDyn || !vitest) throw new Error("missing fallback targets");

		const dynImpact = project.graph.testImpact(dyn);
		expect(dynImpact.tests).toEqual([]);
		expect(dynImpact.fallbacks).toHaveLength(1);
		expect(dynImpact.fallbacks[0]?.fallback.reason).toBe("dynamic-name");
		expect(dynImpact.fallbacks[0]?.fallback.runner).toBe("bun:test");
		expect(dynImpact.fallbacks[0]?.fallback.path).toBe("test/billing.test.ts");

		// A dynamic test inside a static suite resolves to its dynamic-name fallback, not suite setup.
		const nestedDynImpact = project.graph.testImpact(nestedDyn);
		expect(nestedDynImpact.tests).toEqual([]);
		expect(nestedDynImpact.sharedSetup).toEqual([]);
		expect(nestedDynImpact.fallbacks).toHaveLength(1);
		expect(nestedDynImpact.fallbacks[0]?.fallback.reason).toBe("dynamic-name");
		expect(nestedDynImpact.fallbacks[0]?.fallback.suite?.qualifiedName).toBe("billing");

		const vitestImpact = project.graph.testImpact(vitest);
		expect(vitestImpact.tests).toEqual([]);
		expect(vitestImpact.sharedSetup).toEqual([]);
		expect(vitestImpact.fallbacks.map((f) => `${f.fallback.kind}:${f.fallback.reason}:${f.fallback.runner}`)).toEqual([
			"hook:unsupported-runner:vitest",
			"test:unsupported-runner:vitest",
		]);
		expect(project.graph.fileSymbols("test/legacy.test.ts")).toEqual([]);
	});

	test("outdated schema versions are deleted and rebuilt on open", async () => {
		const tempRoot = mkdtempSync(join(tmpdir(), "astrograph-rebuild-"));
		try {
			writeFileSync(join(tempRoot, "index.ts"), "export function ping() { return 1; }\n");
			const dbPath = join(tempRoot, INDEX_DIR, "graph.db");
			mkdirSync(dirname(dbPath), { recursive: true });
			const stale = new Database(dbPath, { create: true });
			stale.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
			stale.query("INSERT INTO meta (key, value) VALUES ('schema_version', '8')").run();
			stale.exec("CREATE TABLE leftover (id INTEGER)");
			stale.close();

			const rebuilt = Project.open(tempRoot);
			try {
				const version = rebuilt.db
					.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'schema_version'")
					.get()?.value;
				expect(version).toBe(SCHEMA_VERSION);
				expect(rebuilt.db.query("SELECT name FROM sqlite_master WHERE name = 'leftover'").all()).toEqual([]);
				await rebuilt.sync();
				expect(rebuilt.graph.lookup("ping").symbol?.name).toBe("ping");
			} finally {
				rebuilt.close();
			}
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});
});

describe("affected", () => {
	test("deduplicates inputs and separates direct, transitive, inferred, shared setup and fallbacks", () => {
		const res = project.graph.affected(["src/billing.ts", "./src/billing.ts", "src/lib/format.ts"]);
		expect(res.files).toEqual(["src/billing.ts", "src/lib/format.ts"]);
		expect(res.missing).toEqual([]);

		// Direct and transitive exact dependents (deduplicated across files)
		expect(res.dependents.map((d) => `${d.symbol.qualifiedName}@${d.depth}`)).toContain("checkout@1");
		expect(res.dependents.map((d) => `${d.symbol.qualifiedName}@${d.depth}`)).toContain("BaseRepo.log@1");
		expect(res.dependents.map((d) => `${d.symbol.qualifiedName}@${d.depth}`)).toContain("UserRepo.find@2");
		expect(res.dependents.map((d) => `${d.symbol.qualifiedName}@${d.depth}`)).toContain("Profile@3");
		expect(res.dependents.map((d) => `${d.symbol.qualifiedName}@${d.depth}`)).toContain("runAudit@1");

		// Inferred path stays separated from exact dependents
		expect(res.inferredDependents.map((d) => d.symbol.qualifiedName)).toEqual(["untypedCheckout"]);
		expect(res.dependents.map((d) => d.symbol.qualifiedName)).not.toContain("untypedCheckout");

		// Named candidate tests (direct and transitive via helper)
		expect(res.tests.map((t) => `${t.test.qualifiedName}@${t.depth}`)).toEqual([
			"billing > charge > handles edge@1",
			"billing > refund > handles edge@1",
			"billing > refund > audits via helper@2",
		]);

		// Shared setup (top-level + file beforeAll + suite beforeAll) stays separate from direct tests
		expect(res.sharedSetup.map((s) => `${s.hook?.qualifiedName ?? "<file>"}:${s.scope}`)).toEqual([
			"<file>:file",
			"beforeAll:file",
			"billing > beforeAll:suite",
		]);

		// Dynamic-name and unsupported-runner fallbacks stay separate
		expect(res.fallbacks.map((f) => `${f.fallback.reason}:${f.fallback.runner}:${f.fallback.kind}`)).toEqual([
			"dynamic-name:bun:test:test",
			"dynamic-name:bun:test:test",
			"unsupported-runner:vitest:hook",
			"unsupported-runner:vitest:test",
		]);

		// Unrelated file is not pulled in
		expect(res.dependents.some((d) => d.symbol.path === "src/isolated.ts")).toBe(false);
	});

	test("missing paths and files with no static callers never imply safe test omission", () => {
		const missingOnly = run("affected", { files: ["src/does-not-exist.ts"] });
		expect(missingOnly).toContain("missing/unindexed (1): src/does-not-exist.ts");
		expect(missingOnly).toContain("never imply safe test omission");

		const unrelated = run("affected", { files: ["src/isolated.ts"] });
		expect(unrelated).toContain("Affected by 1 indexed file(s) (src/isolated.ts):");
		expect(unrelated).toContain("No static path does not imply tests can be skipped");

		const mixed = run("affected", { files: ["src/billing.ts", "src/deleted.ts"] });
		expect(mixed).toContain("missing/unindexed (1): src/deleted.ts");
		expect(mixed).toContain("Candidate tests (exact):");
		expect(mixed).toContain("Shared setup (uncertain — execution not asserted):");
		expect(mixed).toContain("Unsupported / dynamic test fallbacks:");
		expect(mixed).toContain("Inferred paths [inferred]:");
	});

	test("tight budget keeps summary bounded and exposes offset continuation", () => {
		const first = run("affected", { files: ["src/billing.ts", "src/lib/format.ts"], maxTokens: 160 });
		expect(estimateTokens(first)).toBeLessThan(160 * 1.5);
		expect(first).toContain("Affected by 2 indexed file(s)");
		expect(first).toMatch(
			/… \d+ more \(showing 1–\d+ of \d+\); budget reached; raise maxTokens or continue with offset=(\d+)/,
		);

		const match = /continue with offset=(\d+)/.exec(first);
		const nextOffset = Number(match?.[1] ?? 0);
		expect(nextOffset).toBeGreaterThan(0);

		const second = run("affected", {
			files: ["src/billing.ts", "src/lib/format.ts"],
			offset: nextOffset,
			limit: 3,
			maxTokens: 500,
		});
		expect(second).toContain(`showing ${nextOffset + 1}–`);
	});
});

describe("ambiguous references", () => {
	const files: Record<string, string> = {
		"src/store.ts": `export class Cart { total() {} save() {} reset() {} only() {} }
export class Invoice { total() {} save() {} reset() {} }
export function total() {}
export class Worker { boot() {} }`,
		"src/use.ts": `import { Cart } from "./store";
export function typed(cart: Cart) { cart.total(); cart.save(); cart.only(); }
export function once(a) { a.save(); a.reset(); }
export function many(a, b) {
  a.total();
  b.total();
  a.total();
}`,
		"src/boot-a.js": `function boot() {}`,
		"src/boot-b.js": `function boot() {}`,
		"src/run.js": `function start(a) {
  boot();
}`,
		"php/Shelf.php": `<?php
class Shelf { public function total() {} }
class Rack { public function total() {} }
function count_all($x) { return $x->total(); }`,
	};
	let dir: string;
	let repo: Project;

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "astrograph-ambiguous-"));
		for (const [path, content] of Object.entries(files)) {
			mkdirSync(dirname(join(dir, path)), { recursive: true });
			writeFileSync(join(dir, path), content);
		}
		repo = Project.open(dir, { create: true });
		await repo.sync();
	});

	afterAll(() => {
		repo.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const query = (tool: string, args: Args) => {
		const t = getTool(tool);
		if (!t) throw new Error(`no tool ${tool}`);
		return t.run(repo.graph, args);
	};
	const id = (ref: string) => `#${repo.graph.lookup(ref).symbol?.id}`;
	/** The `path:line` of every possible caller listed in an answer. */
	const listed = (text: string) => [...text.matchAll(/^ {2}(\S+:\d+) {2}/gm)].map((m) => m[1]);

	test("zero: a method with a unique name answers as before", () => {
		expect(query("callers", { symbol: "Cart.only" })).toBe(
			`1 reference(s) to method Cart.only (src/store.ts:1), by file:\nsrc/use.ts\n  :2  function typed  ${id("typed")}`,
		);
		expect(query("impact", { symbol: "Cart.only" })).not.toContain("unknown receiver");
		expect(query("node", { symbol: "Cart.only" })).toContain("  referenced by: 1   references: 0");
	});

	test("one: the possible caller is listed apart, with path:line and its enclosing symbol", () => {
		const text = query("callers", { symbol: "Cart.save" });
		expect(text).toStartWith("1 reference(s) to method Cart.save (src/store.ts:1), by file:\nsrc/use.ts\n  :2  ");
		expect(text).toContain(
			"1 call(s) named save have an unknown receiver and may target this method or another with the same name",
		);
		expect(text).toContain(`  src/use.ts:3  function once  ${id("once")}`);
		expect(listed(text)).toEqual(["src/use.ts:3"]);
	});

	test("many: a top-level function and the other language are not counted", () => {
		expect(listed(query("callers", { symbol: "Cart.total" }))).toEqual([
			"src/use.ts:5",
			"src/use.ts:6",
			"src/use.ts:7",
		]);
		expect(listed(query("callers", { symbol: "Shelf::total" }))).toEqual(["php/Shelf.php:4"]);
		const fn = query("callers", { symbol: "src/store.ts:total" });
		expect(fn).toStartWith("Nothing in the index references total.\n");
		expect(fn).not.toContain("unknown receiver");
	});

	test("a bare call that several top-level declarations match is not a method's", () => {
		const text = query("callers", { symbol: "src/boot-a.js:boot" });
		expect(text).toContain("may target this function or another with the same name");
		expect(listed(text)).toEqual(["src/run.js:2"]);
		expect(query("callers", { symbol: "Worker.boot" })).toBe("Nothing in the index references Worker.boot.");
	});

	test("with no resolved reference, the answer does not say nothing references it", () => {
		const text = query("callers", { symbol: "Cart.reset" });
		expect(text).toStartWith("No resolved reference to method Cart.reset (src/store.ts:1).");
		expect(text).not.toContain("Nothing in the index");
		expect(listed(text)).toEqual(["src/use.ts:3"]);
	});

	test("impact and node give the count, and impact's entries do not change", () => {
		const symbol = id("Cart.total");
		const impact = query("impact", { symbol: "Cart.total" });
		expect(impact).toContain("may affect 1 symbol(s) in 1 file(s)");
		expect(impact).not.toContain("function many");
		expect(impact).toContain(`3 call(s) named total have an unknown receiver`);
		expect(impact).toContain(`astrograph_callers ${symbol}`);
		expect(query("node", { symbol: "Cart.total" })).toContain(
			`  referenced by: 1 (+3 possible, see astrograph_callers ${symbol})   references: 0`,
		);
		const none = query("impact", { symbol: "Cart.reset" });
		expect(none).toStartWith("No resolved reference path leads to Cart.reset.");
		expect(none).toContain("1 call(s) named reset have an unknown receiver");
	});

	test("limit and offset page through the references and then the possible callers", () => {
		const first = query("callers", { symbol: "Cart.total", limit: 2 });
		expect(listed(first)).toEqual(["src/use.ts:5"]);
		expect(first).toContain("… 2 more possible (showing 1–1 of 3); continue with offset=2");
		const next = query("callers", { symbol: "Cart.total", offset: 2 });
		expect(listed(next)).toEqual(["src/use.ts:6", "src/use.ts:7"]);
		expect(next).toStartWith("1 reference(s) to method Cart.total (src/store.ts:1), all before offset=2.\n\n");
	});

	test("a tight budget keeps the count and says where the rest starts", () => {
		const text = query("callers", { symbol: "Cart.total", maxTokens: 10 });
		expect(text).toContain("3 call(s) named total have an unknown receiver");
		expect(listed(text)).toEqual([]);
		expect(text).toContain("offset=1");
		const rest = query("callers", { symbol: "Cart.total", offset: 1, maxTokens: 110 });
		expect(listed(rest).length).toBeGreaterThan(0);
		expect(listed(rest).length).toBeLessThan(3);
		expect(rest).toMatch(/… [12] more possible \(showing 1–[12] of 3\); budget reached/);
		expect(estimateTokens(rest)).toBeLessThanOrEqual(110);
	});

	test("an answer never sends the caller back to the same offset", () => {
		for (const symbol of ["Cart.total", "Cart.save", "Cart.only"]) {
			for (let maxTokens = 10; maxTokens <= 200; maxTokens += 5) {
				for (let offset = 0; offset < 4; offset++) {
					const text = query("callers", { symbol, offset, maxTokens });
					const next = /continue with offset=(\d+)/.exec(text)?.[1];
					if (next) expect(Number(next)).toBeGreaterThan(offset);
				}
			}
		}
	});

	test("an offset past both lists says so", () => {
		const text = query("callers", { symbol: "Cart.total", offset: 10 });
		expect(listed(text)).toEqual([]);
		expect(text).toEndWith("(not counted above):\n… all of them are before offset=10");
	});
});

describe("ambiguous references left out of other queries", () => {
	const shared = {
		"src/cart.ts": `export class Cart {
  save() {}
}`,
		"src/order.ts": `export class Order {
  save() {}
}`,
		"test/use.test.js": `import { test } from "bun:test";
test("saves", () => {
  const x = make();
  x.save();
});`,
	};
	const unknown: Record<string, string> = {
		...shared,
		"src/use.js": `export function checkout(x) {
  x.save();
}`,
		"src/own.ts": `export class Draft {
  keep(x) { x.save(); }
  save() {}
}`,
		"php/Shelf.php": `<?php
class Shelf { public function save() {} }`,
		"php/use.php": `<?php
function store_all($x) { return $x->save(); }`,
	};
	/** The same project where every receiver is known. */
	const known: Record<string, string> = {
		...shared,
		"src/use.ts": `import { Cart } from "./cart";
export function checkout(x: Cart) {
  x.save();
}`,
		"test/use.test.js": `import { test } from "bun:test";
import { checkout } from "../src/use";
test("saves", () => {
  checkout(make());
});`,
	};
	const dirs: string[] = [];
	let repo: Project;
	let control: Project;

	const open = async (files: Record<string, string>) => {
		const dir = mkdtempSync(join(tmpdir(), "astrograph-elsewhere-"));
		dirs.push(dir);
		for (const [path, content] of Object.entries(files)) {
			mkdirSync(dirname(join(dir, path)), { recursive: true });
			writeFileSync(join(dir, path), content);
		}
		const project = Project.open(dir, { create: true });
		await project.sync();
		return project;
	};

	beforeAll(async () => {
		repo = await open(unknown);
		control = await open(known);
	});

	afterAll(() => {
		repo.close();
		control.close();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	const run = (project: Project, tool: string, args: Args) => {
		const t = getTool(tool);
		if (!t) throw new Error(`no tool ${tool}`);
		return t.run(project.graph, args);
	};
	const query = (tool: string, args: Args) => run(repo, tool, args);
	const id = (ref: string, project = repo) => `#${project.graph.lookup(ref).symbol?.id}`;

	test("affected counts possible callers apart, and those in test files", () => {
		const text = query("affected", { files: ["src/cart.ts"] });
		expect(text).toContain("dependents: 0 exact, 0 inferred · candidate tests: 0 exact, 0 inferred");
		// use.js, the test and Draft.keep; the PHP call cannot reach a TypeScript method.
		expect(text).toContain("possible callers: 3 (1 in files with tests)");
		expect(text).toContain(`astrograph_callers ${id("Cart.save")} (save: 3)`);
		expect(text).toContain("No resolved static reference found");
	});

	test("affected counts a call once and leaves out calls from the changed symbols", () => {
		const two = query("affected", { files: ["src/cart.ts", "src/order.ts"] });
		expect(two).toContain("possible callers: 3 (1 in files with tests)");
		// Draft.keep is itself changed; its call adds nothing to choose.
		const own = query("affected", { files: ["src/cart.ts", "src/own.ts"] });
		expect(own).toContain("possible callers: 2 (1 in files with tests)");
	});

	test("affected lists each language apart", () => {
		const text = query("affected", { files: ["src/cart.ts", "php/Shelf.php"] });
		expect(text).toContain("possible callers: 4 (1 in files with tests)");
		expect(text).toContain(`astrograph_callers ${id("Cart.save")} (save: 3), ${id("Shelf::save")} (save: 1)`);
	});

	test("trace and callees say why they found nothing", () => {
		const trace = query("trace", { from: "checkout", to: "Cart.save" });
		expect(trace).toStartWith("No resolved reference path from checkout to Cart.save within 6 hops.\n");
		expect(trace).toContain("1 call(s) in checkout to 1 name(s) (save) have an unknown target");
		expect(trace).toContain(`astrograph_callees ${id("checkout")} with includeExternal`);
		const callees = query("callees", { symbol: "checkout" });
		expect(callees).toStartWith("No resolved reference from checkout to an indexed symbol.\n");
		expect(callees).toContain("1 call(s) in checkout to 1 name(s) (save) have an unknown target");
		// With includeExternal they are already listed.
		const all = query("callees", { symbol: "checkout", includeExternal: true });
		expect(all).toContain("save  [ambiguous]");
		expect(all).not.toContain("unknown target");
		// A class speaks for its members.
		expect(query("callees", { symbol: "Draft" })).toContain("1 call(s) in Draft to 1 name(s)");
	});

	test("impact on a class reports possible calls to its members", () => {
		const text = query("impact", { symbol: "Cart" });
		expect(text).toStartWith("No resolved reference path leads to Cart.\n");
		expect(text).toContain("3 call(s) with an unknown receiver may target a member of Cart");
		expect(text).toContain("they are not traversed");
		expect(text).toContain(`astrograph_callers ${id("Cart.save")} (save: 3)`);
		expect(text).not.toContain("test saves");
		expect(query("impact", { symbol: "Draft" })).toContain("2 call(s) with an unknown receiver");
	});

	test("answers where every receiver is known do not change", () => {
		const save = id("Cart.save", control);
		expect(run(control, "affected", { files: ["src/order.ts"] })).toBe(
			"Affected by 1 indexed file(s) (src/order.ts):\n" +
				"  dependents: 0 exact, 0 inferred · candidate tests: 0 exact, 0 inferred · shared setup: 0 · unsupported/fallback: 0\n" +
				"\nNo static references found for the indexed file(s). No static path does not imply tests can be skipped.",
		);
		expect(run(control, "affected", { files: ["src/cart.ts"] })).not.toContain("possible");
		expect(run(control, "trace", { from: "Cart.save", to: "checkout" })).toBe(
			"No reference path from Cart.save to checkout within 6 hops.",
		);
		expect(run(control, "callees", { symbol: "Cart.save" })).toBe("Cart.save references no indexed symbols.");
		expect(run(control, "callees", { symbol: "checkout" })).toBe(
			`1 symbol(s) referenced by function checkout (call line → target):\n  :3  method Cart.save  src/cart.ts:2  ${save}`,
		);
		expect(run(control, "trace", { from: "checkout", to: "Cart.save" })).toContain("(1 hop(s))");
		expect(run(control, "impact", { symbol: "Order" })).toBe("Nothing in the index depends on Order.");
		expect(run(control, "impact", { symbol: "Cart" })).not.toContain("unknown receiver");
	});

	test("answers stay within their budget", () => {
		for (let maxTokens = 200; maxTokens <= 600; maxTokens += 20) {
			for (const [tool, args] of [
				["affected", { files: ["src/cart.ts"] }],
				["impact", { symbol: "Cart" }],
				["callees", { symbol: "checkout" }],
			] as const) {
				const text = query(tool, { ...args, maxTokens } as Args);
				expect(estimateTokens(text)).toBeLessThanOrEqual(maxTokens);
			}
		}
	});
});

describe("ambiguous references left out: hints, budgets and exclusions", () => {
	const deep = "src/a/rather/long/directory/name/that/goes/on/and/on/for/a/while/to/make/paths/long";
	const longName = "ReservationSettlementCoordinatorWithAVeryDescriptiveName";
	const fillers = (prefix: string) => Array.from({ length: 600 }, (_, i) => `export const ${prefix}${i} = ${i};`);
	const files: Record<string, string> = {
		// Bare names declared by several kinds: each reference kind fits only some of them.
		"src/dual.ts": `export interface Widget {}
export function Widget() {}
export const Thing = 1;
export type Thing = string;`,
		"src/dual2.ts": `export interface Widget {}
export function Widget() {}
export class Thing {}`,
		"src/script1.js": `function a() { Widget(); }
function b() { new Widget(); }
function c() { new Thing(); }`,
		"src/script2.tsx": `function d() { return <Thing />; }`,
		// Calls made by the changed class or file itself.
		"src/own.ts": `export class Draft {
  static {
    make().publish();
  }
  publish() {}
}
export class Post { publish() {} }
make().publish();`,
		"src/outside.ts": `export function send(x) { x.publish(); }`,
		// Inferred dependents, a namesake class, a possible class call, members and long names.
		[`${deep}/one.ts`]: `export class ${longName} {
  settle() {}
  refund() {}
  onlyHere() {}
}
export function useOne(x) { x.onlyHere(); }
export function useTwo(x) { useOne(x); }
export function useThree() { return new ${longName}(); }`,
		[`${deep}/two.ts`]: `export class ${longName} {
  settle() {}
  refund() {}
}`,
		"src/pending.ts": `export function reconcile(x) {
  x.settle();
  x.refund();
  x.settle();
  x.refund();
  x.settle();
}
export function construct() { return new ${longName}(); }`,
		"php/Shelf.php": `<?php
class Shelf { public function stack() {} }
class Rack { public function stack() {} }`,
		"php/use.php": `<?php
function fill($x) { return $x->stack(); }`,
		"src/many1.ts": [`export class M1 { ping() {} a() {} b() {} c() {} d() {} }`, ...fillers("first")].join("\n"),
		"src/many2.ts": [`export class M2 { ping() {} a() {} b() {} c() {} d() {} }`, ...fillers("second")].join("\n"),
		"src/pings.ts": `export function hit(x) { x.ping(); x.a(); x.b(); x.c(); x.d(); }`,
	};
	let dir: string;
	let repo: Project;

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "astrograph-left-out-"));
		for (const [path, content] of Object.entries(files)) {
			mkdirSync(dirname(join(dir, path)), { recursive: true });
			writeFileSync(join(dir, path), content);
		}
		repo = Project.open(dir, { create: true });
		await repo.sync();
	});

	afterAll(() => {
		repo.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const query = (tool: string, args: Args) => {
		const t = getTool(tool);
		if (!t) throw new Error(`no tool ${tool}`);
		return t.run(repo.graph, args);
	};
	const symbol = (ref: string) => {
		const found = repo.graph.lookup(ref);
		if (!found.symbol) throw new Error(`no symbol ${ref}`);
		return found as typeof found & { symbol: NonNullable<typeof found.symbol> };
	};

	test("every counted reference is listed by one of the hinted symbols, once", () => {
		for (const [file, total] of [
			["src/dual.ts", 4],
			["src/dual2.ts", 4],
		] as const) {
			const text = query("affected", { files: [file] });
			expect(text).toContain(`possible callers: ${total}`);
			const summary = repo.graph.possibleCallersOfFiles([file]);
			expect(summary.targets.reduce((sum, t) => sum + t.count, 0)).toBe(total);
			const listed = new Set<string>();
			for (const target of summary.targets) {
				const edges = repo.graph.possibleCallers(symbol(`#${target.id}`).symbol, 0, 100).edges;
				expect(edges.length).toBeGreaterThanOrEqual(target.count);
				for (const e of edges) listed.add(`${e.path}:${e.line}`);
			}
			expect(listed.size).toBe(total);
		}
	});

	test("calls made by the class or the changed file itself are left out", () => {
		// The static block is the class's own; the top-level call of its file is not.
		expect(query("impact", { symbol: "Draft" })).toContain("2 call(s) with an unknown receiver");
		expect(query("affected", { files: ["src/own.ts"] })).toContain("possible callers: 1,");
	});

	test("the count of callers in files with tests is printed only when there are some", () => {
		const text = query("affected", { files: ["php/Shelf.php"] });
		expect(text).toContain("possible callers: 1,");
		expect(text).not.toContain("files with tests");
	});

	test("the hint takes the lowest id whatever the order of the files", () => {
		const forward = repo.graph.possibleCallersOfFiles(["src/many1.ts", "src/many2.ts"]);
		const backward = repo.graph.possibleCallersOfFiles(["src/many2.ts", "src/many1.ts"]);
		expect(backward).toEqual(forward);
		const ping = forward.targets.find((t) => t.name === "ping");
		expect(ping?.id).toBe(Math.min(symbol("M1.ping").symbol.id, symbol("M2.ping").symbol.id));
		const text = query("affected", { files: ["src/many1.ts", "src/many2.ts"] });
		expect(text).toContain("(+2 more)");
		expect(text).not.toContain("name(s)");
	});

	test("an empty callees or trace says that its list has one line per name", () => {
		for (const text of [
			query("callees", { symbol: "reconcile" }),
			query("trace", { from: "reconcile", to: "useOne" }),
		]) {
			expect(text).toContain("5 call(s) in reconcile");
			expect(text).toContain("2 name(s) (settle, refund)");
			expect(text).toContain("one line per name");
		}
	});

	test("below 100 tokens the count stays on the shortest line", () => {
		for (let maxTokens = 10; maxTokens <= 24; maxTokens += 2) {
			const text = query("callees", { symbol: "reconcile", maxTokens });
			expect(text).toBe("reconcile: 5 ambiguous call(s).");
		}
		for (let maxTokens = 40; maxTokens <= 68; maxTokens++) {
			const text = query("callees", { symbol: "reconcile", maxTokens });
			expect(text).toContain("5");
			expect(estimateTokens(text)).toBeLessThanOrEqual(maxTokens);
		}
		expect(query("affected", { files: [`${deep}/two.ts`], maxTokens: 10 })).toMatch(/possible callers: \d+$/m);
	});

	test("from 100 tokens no answer exceeds a budget that it fits without the counts", () => {
		const none = { total: 0, calls: 0, inTests: 0, targets: [] };
		const page = { offset: 0, limit: 100 };
		const classes = [symbol(longName), symbol("Draft")];
		const affected = [[`${deep}/one.ts`], [`${deep}/two.ts`], ["src/dual.ts"], ["php/Shelf.php"]];
		const over: string[] = [];
		const check = (label: string, maxTokens: number, without: string, text: string) => {
			if (estimateTokens(without) <= maxTokens && estimateTokens(text) > maxTokens) {
				over.push(`${label} @${maxTokens}: ${estimateTokens(text)}`);
			}
		};
		// The sweep covers both notes, inferred dependents and the alternatives list.
		const widest = query("impact", { symbol: longName });
		expect(widest).toContain("[inferred]");
		expect(widest).toContain(`named ${longName}`);
		expect(widest).toContain("may target a member");
		expect(widest).toContain("Other symbols share this name");
		for (let maxTokens = 100; maxTokens <= 1000; maxTokens++) {
			for (const lookup of classes) {
				const entries = repo.graph.impact(lookup.symbol, 2);
				const possible = repo.graph.possibleCallers(lookup.symbol);
				check(
					`impact ${lookup.symbol.name}`,
					maxTokens,
					formatImpact(lookup, entries, possible, none, page, maxTokens),
					formatImpact(lookup, entries, possible, repo.graph.possibleMemberCallers(lookup.symbol), page, maxTokens),
				);
			}
			for (const paths of affected) {
				check(
					`affected ${paths}`,
					maxTokens,
					formatAffected(repo.graph.affected(paths), none, page, maxTokens),
					query("affected", { files: paths, maxTokens }),
				);
			}
			const reconcile = symbol("reconcile");
			check(
				"callees",
				maxTokens,
				formatCallees(reconcile, [], undefined, page, maxTokens),
				query("callees", { symbol: "reconcile", maxTokens }),
			);
		}
		expect(over).toEqual([]);
	});
});
