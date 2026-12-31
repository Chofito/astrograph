import { beforeAll, describe, expect, test } from "bun:test";
import { extract } from "../src/core/extract";
import type { Extraction } from "../src/core/extract/types";
import { initParsers } from "../src/core/parser";

beforeAll(() => initParsers());

const symbols = (x: Extraction) => x.symbols.map((s) => `${s.kind} ${s.qualifiedName}`);
const refs = (x: Extraction) =>
	x.refs.map((r) => {
		const from = r.from === null ? "<file>" : x.symbols[r.from]?.qualifiedName;
		const target = r.receiver ? `${r.receiver}.${r.name}` : r.name;
		return `${from} ${r.kind} ${target}${r.hints ? ` [${r.hints.join(" | ")}]` : ""}`;
	});

describe("typescript", () => {
	test("declarations: top level and class members only", () => {
		const x = extract(
			"typescript",
			`export class Service extends Base implements Port {
				private count = 0;
				handler = () => this.run();
				run(): void { const local = 1; function inner() {} }
			}
			export const make = () => new Service();
			interface Port { run(): void }
			type Id = string;
			enum Color { Red }
			describe("x", () => { const notASymbol = 1; });`,
		);
		expect(symbols(x)).toEqual([
			"class Service",
			"property Service.count",
			"method Service.handler",
			"method Service.run",
			"function make",
			"interface Port",
			"method Port.run",
			"type Id",
			"enum Color",
		]);
		expect(x.symbols.find((s) => s.name === "Service")?.exported).toBe(true);
		expect(x.symbols.find((s) => s.name === "Port")?.exported).toBe(false);
	});

	test("references: calls, new, inheritance, JSX", () => {
		const x = extract(
			"tsx",
			`class A extends B implements C { m() { this.n(); helper(); ns.fn(); } }
			function View() { return <Layout><Item.Row /><div /></Layout>; }`,
		);
		expect(refs(x)).toEqual([
			"A extends B",
			"A implements C",
			"A.m call this.n",
			"A.m call helper",
			"A.m call ns.fn",
			"View render Layout",
			"View render Item.Row",
		]);
	});

	test("receiver types from annotations, new, fields, parameter properties and return types", () => {
		const x = extract(
			"typescript",
			`class Ctl {
				private repo: Repo;
				constructor(private readonly mailer: Mailer) {}
				async handle(input: Input) {
					const user = new User();
					const conn = await connect();
					user.save(); input.check(); this.repo.find(); this.mailer.send(); conn.query();
				}
			}`,
		);
		const hinted = refs(x).filter((r) => r.includes("["));
		expect(hinted).toEqual([
			"Ctl.handle call user.save [User]",
			"Ctl.handle call input.check [Input]",
			"Ctl.handle call this.repo.find [Repo]",
			"Ctl.handle call this.mailer.send [Mailer]",
			"Ctl.handle call conn.query [()connect]",
		]);
	});

	test("type and value uses of imported and top-level names", () => {
		const x = extract(
			"typescript",
			`import { Dto, Status, toDto, Base } from "./domain";
			import * as ns from "./ns";
			import type { Other } from "./other";
			export const Schema = z.object({ status: Status.optional() });
			export type Row = { dto: Dto; other: ns.Thing };
			interface Props { row: Row }
			class View { private dto?: Dto; }
			export function list(rows: Row[], s = Schema): Promise<Dto[]> {
				const local: Local = 1;
				return rows.map(toDto).filter(<T>(r: T) => Status.options.includes(r));
			}
			const handlers = { toDto, Schema };
			function generic<T extends Other>(value: T) {}`,
		);
		const uses = refs(x).filter((r) => / (type|use) /.test(r));
		expect(uses).toEqual([
			"Schema use Status",
			"Row type Dto",
			"Row type ns.Thing",
			"Props.row type Row",
			"View.dto type Dto",
			"list type Row",
			"list use Schema",
			"list type Dto",
			"list use toDto",
			"list use Status",
			"handlers use toDto",
			"handlers use Schema",
			"generic type Other",
		]);
	});

	test("complex receivers are marked unknown, not bare calls", () => {
		const x = extract("typescript", "export function f() { items().filter(Boolean); }");
		expect(refs(x)).toContain("f call ?.filter");
	});

	test("references record the free name they start from", () => {
		const roots = (lang: "typescript" | "javascript", source: string) =>
			extract(lang, source).refs.flatMap((r) => (r.kind === "call" ? [`${r.name}<${r.root ?? ""}`] : []));
		expect(
			roots(
				"typescript",
				`export async function f() {
					z.string().min();
					new Date().getTime();
					(await load())!.rows[0]?.trim();
					process.env.HOME.at();
					[1].includes();
					this.a.b();
					(raw as Foo).cast();
					const qc = useClient();
					qc.direct();
					qc.a().chained();
				}`,
			),
		).toEqual([
			...["min<z", "string<z", "getTime<Date", "trim<load", "load<load", "at<process", "includes<", "b<"],
			...["cast<", "useClient<useClient", "direct<useClient", "chained<", "a<useClient"],
		]);
		// The JS grammar has its own parameter nodes.
		expect(
			roots(
				"javascript",
				`function f(a, { b, c: [d] }, e = 1, ...g) { a.m(); b.m(); c.m(); d.m(); e.m(); g.m(); }
				const h = i => i.m();
				const k = function l() { l.m(); };
				function n() { o.m(); for (var o of []) {} { class p {} p.m(); } p.m(); }`,
			),
		).toEqual(["m<", "m<", "m<c", "m<", "m<", "m<", "m<", "m<", "m<", "m<", "m<p"]);
	});

	test("imports, require and re-exports", () => {
		const x = extract(
			"typescript",
			`import Def, { a as b } from "./x";
			import * as ns from "pkg";
			const { c } = require("./c");
			export { b as bb };
			export * from "./all";
			export { d } from "./d";
			export default function main() {}`,
		);
		expect(x.imports).toEqual([
			{ local: "Def", imported: "default", source: "./x", reexport: false },
			{ local: "b", imported: "a", source: "./x", reexport: false },
			{ local: "ns", imported: "*", source: "pkg", reexport: false },
			{ local: "c", imported: "c", source: "./c", reexport: false },
			{ local: "bb", imported: "b", source: null, reexport: true },
			{ local: "*", imported: "*", source: "./all", reexport: true },
			{ local: "d", imported: "d", source: "./d", reexport: true },
			{ local: "default", imported: "main", source: null, reexport: true },
		]);
	});

	test("bun:test: nested suites, same names, helper call, shared hooks and modifiers", () => {
		const x = extract(
			"typescript",
			`import { beforeAll, beforeEach, describe, it, test } from "bun:test";
			import { alpha, beta, initDb, runHelper } from "./app";

			function invokeHelper() { return runHelper(); }

			beforeAll(() => { initDb(); });

			describe("outer", () => {
				beforeEach(() => { alpha(); });
				describe("first", () => {
					test("same name", () => { alpha(); });
				});
				describe("second", () => {
					it("same name", () => { beta(); });
					test.skip("via helper", () => { invokeHelper(); });
					test.if(true)("conditional", () => { beta(); });
					test.todo("planned case");
				});
			});`,
		);
		expect(symbols(x)).toEqual([
			"function invokeHelper",
			"hook beforeAll",
			"suite outer",
			"hook outer > beforeEach",
			"suite outer > first",
			"test outer > first > same name",
			"suite outer > second",
			"test outer > second > same name",
			"test outer > second > via helper",
			"test outer > second > conditional",
			"test outer > second > planned case",
		]);
		expect(refs(x)).toEqual([
			"invokeHelper call runHelper",
			"beforeAll call initDb",
			"outer > beforeEach call alpha",
			"outer > first > same name call alpha",
			"outer > second > same name call beta",
			"outer > second > via helper call invokeHelper",
			"outer > second > conditional call beta",
		]);
		const first = x.symbols.find((s) => s.qualifiedName === "outer > first > same name");
		const second = x.symbols.find((s) => s.qualifiedName === "outer > second > same name");
		expect(first?.startLine).toBe(11);
		expect(first?.endLine).toBe(11);
		expect(second?.startLine).toBe(14);
		expect(second?.endLine).toBe(14);
		expect(x.testFallbacks).toEqual([]);
	});

	test("bun:test: aliased, namespace and require imports", () => {
		const x = extract(
			"typescript",
			`import * as bt from "bun:test";
			import { describe as suite, test as check, beforeAll as setup } from "bun:test";
			const { it: cjsIt } = require("bun:test");
			setup(() => { boot(); });
			suite("aliased", () => { check("runs", () => { work(); }); });
			bt.describe("ns", () => { bt.it("runs", () => { work(); }); });
			cjsIt("cjs", () => { work(); });`,
		);
		expect(symbols(x)).toEqual([
			"hook beforeAll",
			"suite aliased",
			"test aliased > runs",
			"suite ns",
			"test ns > runs",
			"test cjs",
		]);
	});

	test("bun:test: dynamic names and .each record explicit fallbacks without static test IDs", () => {
		const x = extract(
			"typescript",
			`import { describe, test } from "bun:test";
			import { target } from "./target";
			const label = "dyn";
			test(label, () => { target(); });
			test(\`case \${label}\`, () => { target(); });
			test.each([1, 2])("row %i", () => { target(); });
			describe.each(["a", "b"])("group %s", () => {
				test("inside each", () => { target(); });
			});
			describe(\`suite-\${label}\`, () => {
				test("static inside dynamic suite", () => { target(); });
			});`,
		);
		expect(symbols(x)).toEqual(["constant label"]);
		expect(x.testFallbacks).toEqual([
			{ kind: "test", reason: "dynamic-name", runner: "bun:test", suite: null, startLine: 4, endLine: 4 },
			{ kind: "test", reason: "dynamic-name", runner: "bun:test", suite: null, startLine: 5, endLine: 5 },
			{ kind: "test", reason: "dynamic-name", runner: "bun:test", suite: null, startLine: 6, endLine: 6 },
			{ kind: "suite", reason: "dynamic-name", runner: "bun:test", suite: null, startLine: 7, endLine: 9 },
			{ kind: "suite", reason: "dynamic-name", runner: "bun:test", suite: null, startLine: 10, endLine: 12 },
		]);
		expect(refs(x).filter((r) => r.includes("call target"))).toHaveLength(5);
	});

	test("unsupported runners fall back explicitly without creating test symbols", () => {
		const vitest = extract(
			"typescript",
			`import { beforeAll, describe, it } from "vitest";
			import { target } from "./target";
			describe("v", () => {
				beforeAll(() => { target(); });
				it("calls target", () => { target(); });
			});`,
		);
		expect(symbols(vitest)).toEqual([]);
		expect(vitest.testFallbacks).toEqual([
			{ kind: "suite", reason: "unsupported-runner", runner: "vitest", suite: null, startLine: 3, endLine: 6 },
			{ kind: "hook", reason: "unsupported-runner", runner: "vitest", suite: null, startLine: 4, endLine: 4 },
			{ kind: "test", reason: "unsupported-runner", runner: "vitest", suite: null, startLine: 5, endLine: 5 },
		]);

		// Local functions named `test` or `describe` are not misclassified as unsupported runners.
		const local = extract(
			"typescript",
			`function test(name: string, fn: () => void) { fn(); }
			test("not a runner", () => {});`,
		);
		expect(local.testFallbacks).toEqual([]);
	});
});

describe("php", () => {
	test("fully qualified declarations", () => {
		const x = extract(
			"php",
			`<?php
			namespace App\\Http;
			class Ctl extends Base { private $x; const K = 1; public function show() {} }
			interface Port {}
			trait Helps {}
			function helper() {}`,
		);
		expect(symbols(x)).toEqual([
			"class App\\Http\\Ctl",
			"property App\\Http\\Ctl::$x",
			"constant App\\Http\\Ctl::K",
			"method App\\Http\\Ctl::show",
			"interface App\\Http\\Port",
			"trait App\\Http\\Helps",
			"function App\\Http\\helper",
		]);
	});

	test("call targets resolved through namespace and use imports", () => {
		const x = extract(
			"php",
			`<?php
			namespace App;
			use App\\Models\\User;
			use App\\Svc\\{Mailer, Log as L};
			use function App\\fmt\\money;
			class Ctl extends Base {
				use Traits\\Helps;
				function go() { User::find(1); new Mailer(); L::info(); money(); strlen("x"); \\trim(""); parent::go(); $this->x(); }
			}`,
		);
		expect(refs(x)).toEqual([
			"App\\Ctl extends Base [App\\Base]",
			"App\\Ctl extends Helps [App\\Traits\\Helps]",
			"App\\Ctl::go call App\\Models\\User.find [App\\Models\\User::find]",
			"App\\Ctl::go new Mailer [App\\Svc\\Mailer]",
			"App\\Ctl::go call App\\Svc\\Log.info [App\\Svc\\Log::info]",
			"App\\Ctl::go call money [App\\fmt\\money]",
			"App\\Ctl::go call strlen [App\\strlen | strlen]",
			"App\\Ctl::go call trim [trim]",
			"App\\Ctl::go call parent.go",
			"App\\Ctl::go call this.x",
		]);
	});

	test("receiver types from typed params, properties, DI assignments, promotion, new and catch", () => {
		const x = extract(
			"php",
			`<?php
			namespace App;
			use Psr\\Log\\LoggerInterface;
			class Job {
				/** @var Helper */
				protected $helper;
				private Repo $repo;
				public function __construct(LoggerInterface $logger, private Mailer $mailer, Helper $helper) {
					$this->logger = $logger;
					$this->helper = $helper;
				}
				function run(Input $in) {
					$w = new Worker();
					try { $w->go(); } catch (\\RuntimeException $e) { $e->getMessage(); }
					$in->check(); $this->repo->find(); $this->mailer->send(); $this->logger->info(""); $this->helper->help();
				}
			}`,
		);
		const hinted = refs(x)
			.filter((r) => r.includes(" call ") && r.includes("["))
			.map((r) => r.slice(r.indexOf("[")));
		expect(hinted).toEqual([
			"[App\\Worker::go]",
			"[RuntimeException::getMessage]",
			"[App\\Input::check]",
			"[App\\Repo::find]",
			"[App\\Mailer::send]",
			"[Psr\\Log\\LoggerInterface::info]",
			"[App\\Helper::help]",
		]);
	});
});
