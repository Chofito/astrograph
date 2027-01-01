import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const BIN = resolve(import.meta.dir, "../src/bin.ts");
const root = realpathSync(mkdtempSync(join(tmpdir(), "astrograph-cli-")));
const home = join(root, "home");
const project = join(home, "project");
// Nothing here may reach the agents of the person who runs the tests.
const env = {
	PATH: process.env.PATH ?? "",
	HOME: home,
	USERPROFILE: home,
	NO_COLOR: "1",
	BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
};
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function cli(args: string[], cwd = project) {
	const run = Bun.spawn([process.execPath, BIN, ...args], {
		cwd,
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(run.stdout).text(),
		new Response(run.stderr).text(),
		run.exited,
	]);
	return { stdout, stderr, exitCode };
}

/** Every path below the temporary root, with the content of the files. */
function snapshot(): Record<string, string> {
	const entries = readdirSync(root, { recursive: true, withFileTypes: true }).map((entry) => {
		const path = join(entry.parentPath, entry.name);
		return [path, entry.isFile() ? Bun.hash(readFileSync(path)).toString() : "folder"] as const;
	});
	return Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1)));
}

const usage = Bun.spawnSync([process.execPath, BIN, "--help"], { env }).stdout.toString();
// `sync` is an alias of `index`, and `spec` alone lists its subcommands.
const COMMANDS = [...usage.matchAll(/^ {2}(spec [a-z]+|[a-z]+) /gm)].map((m) => m[1] as string).concat("sync", "spec");

beforeAll(async () => {
	mkdirSync(join(project, "src"), { recursive: true });
	writeFileSync(join(project, "src/a.ts"), "export const a = () => 1;\n");
	// `uninit` used to take an option for the name of a folder.
	for (const name of ["--help", "-h", "--yes", "--bogus"])
		mkdirSync(join(project, name, ".astrograph"), { recursive: true });
	expect((await cli(["init"])).exitCode).toBe(0);
	expect((await cli(["install", "--yes"])).exitCode).toBe(0);
	expect(readFileSync(join(home, ".claude.json"), "utf8")).toContain("astrograph");
});

test("the usage text lists the commands that these tests run", () => {
	for (const command of ["init", "uninit", "docs", "status", "serve", "install", "uninstall", "spec review"]) {
		expect(COMMANDS).toContain(command);
	}
});

describe("--help", () => {
	test.each(COMMANDS)("%s shows its usage and changes nothing", async (command) => {
		const before = snapshot();
		const variants = [["--help"], ["-h"], ["--yes", "--help"], ["-h", "--yes"], ["--help", "--bogus"]];
		const runs = await Promise.all(variants.map((args) => cli([...command.split(" "), ...args])));
		const name = command === "sync" ? "index" : command;
		for (const run of runs) {
			expect(run.stdout).toStartWith(`Usage: astrograph ${name}`);
			expect(run.stderr).toBe("");
			expect(run.exitCode).toBe(0);
		}
		expect(snapshot()).toEqual(before);
	});

	test.each([
		"install --target claude --location local --yes --help",
		"uninstall --target claude -yh",
		"uninstall -yh --bogus",
		"install -hy --location",
		"uninstall --target -yh",
		"uninstall --yes --target --help",
		"init --force --help",
		"index --force -h",
		"uninit . --help",
		"serve --mcp --help",
	])("wins over the other options: %s", async (line) => {
		const before = snapshot();
		const run = await cli(line.split(" "));
		expect(run.stdout).toStartWith(`Usage: astrograph ${line.split(" ")[0]}`);
		expect(run.exitCode).toBe(0);
		expect(snapshot()).toEqual(before);
	});
});

describe("unknown options", () => {
	test.each(COMMANDS.filter((command) => command !== "spec"))("%s refuses them before it acts", async (command) => {
		const before = snapshot();
		const extra = ["install", "uninstall"].includes(command) ? ["--yes"] : command === "serve" ? ["--mcp"] : [];
		const run = await cli([...command.split(" "), ...extra, "--bogus"]);
		expect(run.stderr).toMatch(/^error: unknown option '?--bogus/i);
		expect(run.stdout).toBe("");
		expect(run.exitCode).toBe(1);
		expect(snapshot()).toEqual(before);
	});

	test("uninit still removes a folder whose name looks like an option, after --", async () => {
		const run = await cli(["uninit", "--", "--yes"]);
		expect(run.stdout).toBe(`removed ${join(project, "--yes/.astrograph")}\n`);
		expect(run.exitCode).toBe(0);
	});
});

describe("an invalid config.json", () => {
	const broken = join(root, "broken");
	const config = join(broken, ".astrograph/config.json");
	let message = "";

	beforeAll(async () => {
		mkdirSync(broken);
		expect(Bun.spawnSync(["git", "init", "-q"], { cwd: broken, env }).exitCode).toBe(0);
		expect((await cli(["init"], broken)).exitCode).toBe(0);
		writeFileSync(config, '{ "exclude": [ }\n');
		message = (await cli(["status"], broken)).stderr.replace(/^error: |\n$/g, "");
	});

	test.each([
		"status",
		"search a",
		"docs a",
		"init",
		"index",
		"sync",
	])("%s prints one line and exits 1", async (line) => {
		const run = await cli(line.split(" "), broken);
		expect(run.stderr).toStartWith(`error: invalid ${config}: `);
		expect(run.stderr).toBe(`error: ${message}\n`);
		expect(message).not.toContain("\n");
		expect(run.stdout).toBe("");
		expect(run.exitCode).toBe(1);
	});

	test("MCP answers every call with the same message", async () => {
		const client = new Client({ name: "cli-test", version: "1" });
		try {
			await client.connect(
				new StdioClientTransport({ command: process.execPath, args: [BIN, "serve", "--mcp"], cwd: broken, env }),
			);
			for (const call of [
				{ name: "astrograph_status", arguments: {} },
				{ name: "astrograph_status", arguments: {} },
				{ name: "astrograph_docs", arguments: { queries: ["a"] } },
			]) {
				const result = await client.callTool(call);
				expect(result).toEqual({ content: [{ type: "text", text: message }], isError: true });
			}
			expect(message).toStartWith(`invalid ${config}: `);
		} finally {
			await client.close();
		}
	});
});
