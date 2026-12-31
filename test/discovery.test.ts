import { afterEach, beforeEach, expect, test } from "bun:test";
import {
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
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { findProjectRoot } from "../src/core";

const bin = resolve(import.meta.dir, "../src/bin.ts");
let root: string;
let child: string;
beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "astrograph-discovery-")));
	child = join(root, "child");
	mkdirSync(join(root, ".astrograph"));
	mkdirSync(join(child, "src"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test.each(["directory", "file"])("stop at a .git %s unless the checkout has its own index", (kind) => {
	const marker = join(child, ".git");
	if (kind === "directory") mkdirSync(marker);
	else writeFileSync(marker, "gitdir: ../repo/.git/worktrees/child\n");
	const src = join(child, "src");
	expect(findProjectRoot(src)).toBeUndefined();
	mkdirSync(join(child, ".astrograph"));
	expect(findProjectRoot(src)).toBe(child);
});

test("a home index is never inherited by a CLI query", () => {
	const result = Bun.spawnSync(["bun", bin, "status"], { cwd: child, env: { ...process.env, HOME: root } });
	expect(result.exitCode).toBe(2);
	expect(result.stderr.toString()).toContain("astrograph init");
	expect(readdirSync(join(root, ".astrograph"))).toEqual([]);
});

test("a symlinked index does not open its target or fall back to a parent", () => {
	symlinkSync(join(root, ".astrograph"), join(child, ".astrograph"));
	expect(findProjectRoot(child)).toBeUndefined();
});

test.each(["init", "init --force"])("%s refuses a symlinked index directory", (command) => {
	const target = join(root, "target");
	mkdirSync(target);
	writeFileSync(join(target, "graph.db"), "keep");
	symlinkSync(target, join(child, ".astrograph"));
	const result = Bun.spawnSync(["bun", bin, ...command.split(" ")], { cwd: child });
	expect(result.exitCode).toBe(2);
	expect(result.stderr.toString()).toContain("symbolic link");
	expect(readdirSync(target)).toEqual(["graph.db"]);
	expect(readFileSync(join(target, "graph.db"), "utf8")).toBe("keep");
});

test.each([".gitignore", "graph.db", "graph.db-wal"])("init never writes through a symlinked %s", (name) => {
	const target = join(root, "target");
	writeFileSync(target, "keep");
	mkdirSync(join(child, ".astrograph"));
	symlinkSync(target, join(child, ".astrograph", name));
	const result = Bun.spawnSync(["bun", bin, "init"], { cwd: child });
	expect(result.exitCode).toBe(2);
	expect(result.stderr.toString()).toContain("symbolic link");
	expect(readFileSync(target, "utf8")).toBe("keep");
});

test("a file path finds the project that contains it", () => {
	const file = join(child, "src", "a.ts");
	writeFileSync(file, "export const a = 1;\n");
	mkdirSync(join(child, ".astrograph"));
	expect(findProjectRoot(file)).toBe(child);
});

test("a path alias follows the actual checkout boundary", () => {
	mkdirSync(join(child, ".git"));
	const alias = join(root, "alias");
	symlinkSync(join(child, "src"), alias);
	expect(findProjectRoot(alias)).toBeUndefined();
});

test("a running MCP session rechecks the boundary when a checkout appears", async () => {
	const client = new Client({ name: "discovery", version: "1" });
	await client.connect(new StdioClientTransport({ command: "bun", args: [bin, "serve", "--mcp"], cwd: child }));
	try {
		const status = () => client.callTool({ name: "astrograph_status", arguments: {} });
		expect((await status()).isError).not.toBe(true);
		mkdirSync(join(child, ".git"));
		expect((await status()).isError).toBe(true);
		mkdirSync(join(child, ".astrograph"));
		expect((await status()).isError).not.toBe(true);
	} finally {
		await client.close();
	}
});
