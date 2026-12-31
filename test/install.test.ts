import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installAgentGuide, isAstrographGuide } from "../src/cli/install/agent-guide";
import { runInstallCore } from "../src/cli/install/command-install";
import { claudeTarget } from "../src/cli/install/targets/claude";
import { codexTarget } from "../src/cli/install/targets/codex";
import { INSTRUCTIONS } from "../src/mcp";
import { TOOLS } from "../src/tools";

const root = mkdtempSync(join(tmpdir(), "astrograph-install-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const OLD_GUIDE = "---\nname: astrograph\ndescription: an older release\n---\n\n# Astrograph (old)\n";

describe("agent guide install", () => {
	test("recognizes Astrograph guides by their frontmatter", () => {
		expect(isAstrographGuide(OLD_GUIDE)).toBe(true);
		expect(isAstrographGuide("# My own AGENTS.md\nname: astrograph\n")).toBe(false);
	});

	test("installs a missing guide", async () => {
		const dir = join(root, "fresh", "skills", "astrograph");
		const result = await installAgentGuide({ path: dir, source: "directory" });
		expect(result.action).toBe("installed");
		expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toContain("astrograph_outline");
	});

	test("upgrades a guide written by an older release", async () => {
		const dir = join(root, "old", "skills", "astrograph");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "SKILL.md"), OLD_GUIDE);
		const result = await installAgentGuide({ path: dir, source: "directory" });
		expect(result.action).toBe("updated");
		const updated = readFileSync(join(dir, "SKILL.md"), "utf8");
		expect(updated).not.toContain("(old)");
		expect(isAstrographGuide(updated)).toBe(true);
		expect((await installAgentGuide({ path: dir, source: "directory" })).action).toBe("unchanged");
	});

	test("astrograph install refreshes an older skill even when the MCP entry already exists", async () => {
		const savedClaudeDir = process.env.CLAUDE_CONFIG_DIR;
		delete process.env.CLAUDE_CONFIG_DIR;
		try {
			const fakeHome = join(root, "refresh-home");
			const skillDir = join(fakeHome, ".claude", "skills", "astrograph");
			mkdirSync(skillDir, { recursive: true });
			writeFileSync(
				join(fakeHome, ".claude.json"),
				JSON.stringify({
					mcpServers: { astrograph: { type: "stdio", command: "astrograph", args: ["serve", "--mcp"] } },
				}),
			);
			writeFileSync(join(skillDir, "SKILL.md"), OLD_GUIDE);

			const res = await runInstallCore(
				["--target", "claude", "--location", "global", "--yes"],
				{ cwd: root },
				fakeHome,
			);
			expect(res.exitCode).toBe(0);
			expect(res.stdout).toContain("agent guide updated");
			const installed = readFileSync(join(skillDir, "SKILL.md"), "utf8");
			expect(installed).toContain("## When grep is the right tool");
		} finally {
			if (savedClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
			else process.env.CLAUDE_CONFIG_DIR = savedClaudeDir;
		}
	});

	test("never overwrites a file that is not an Astrograph guide", async () => {
		const file = join(root, "AGENTS.md");
		writeFileSync(file, "# My rules\nAlways use tabs.\n");
		const result = await installAgentGuide({ path: file, source: "file" });
		expect(result.action).toBe("skipped");
		expect(readFileSync(file, "utf8")).toBe("# My rules\nAlways use tabs.\n");
	});
});

describe("embedded guide and MCP instructions", () => {
	test("embedded guide lists every MCP tool and explains when grep is the right tool", async () => {
		const dir = join(root, "guide-check", "skills", "astrograph");
		await installAgentGuide({ path: dir, source: "directory" });
		const guide = readFileSync(join(dir, "SKILL.md"), "utf8");

		expect(isAstrographGuide(guide)).toBe(true);
		for (const tool of TOOLS) {
			expect(guide).toContain(`astrograph_${tool.name}`);
		}

		// Structural queries vs literal messages, config keys, and concepts without symbol names
		expect(guide).toContain("`astrograph_callers`");
		expect(guide).toContain("`astrograph_impact`");
		expect(guide).toContain("`astrograph_affected`");
		expect(guide).toContain("## When grep is the right tool");
		expect(guide).toContain("error messages");
		expect(guide).toContain("config and `package.json` keys");
		expect(guide).toContain("Domain concepts");
		expect(guide).toContain("switch to grep instead of rephrasing");

		// Missing index guidance belongs in Reading results, not under the grep section
		const grepSection = guide.split("## When grep is the right tool")[1] ?? "";
		expect(grepSection).not.toContain("astrograph init");
		expect(guide).toContain("astrograph init");
	});

	test("MCP server instructions distinguish structural queries from literal searches concisely", () => {
		expect(INSTRUCTIONS).toContain("astrograph_callers");
		expect(INSTRUCTIONS).toContain("astrograph_impact");
		expect(INSTRUCTIONS).toContain("astrograph_affected");
		expect(INSTRUCTIONS).toContain("literal text (messages, strings, comments, CSS classes, config keys)");
		expect(INSTRUCTIONS).toContain(
			"if astrograph_search or astrograph_context returns nothing relevant, switch to grep",
		);
		expect(INSTRUCTIONS).toContain("astrograph init");
		expect(INSTRUCTIONS).not.toContain("domain concepts that appear only in strings or comments");
	});
});

describe("host config locations", () => {
	const saved = { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME };
	afterAll(() => {
		for (const [key, value] of [
			["CLAUDE_CONFIG_DIR", saved.claude],
			["CODEX_HOME", saved.codex],
		] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	test("default to the home directory", () => {
		delete process.env.CLAUDE_CONFIG_DIR;
		delete process.env.CODEX_HOME;
		expect(claudeTarget.configPath("global", "/p", "/h")).toBe(join("/h", ".claude.json"));
		expect(claudeTarget.agentGuide?.("global", "/p", "/h")?.path).toBe(join("/h", ".claude", "skills", "astrograph"));
		expect(codexTarget.configPath("global", "/p", "/h")).toBe(join("/h", ".codex", "config.toml"));
	});

	test("follow CLAUDE_CONFIG_DIR and CODEX_HOME", () => {
		process.env.CLAUDE_CONFIG_DIR = "/h/.claude-work";
		process.env.CODEX_HOME = "/h/codex-work";
		expect(claudeTarget.configPath("global", "/p", "/h")).toBe(join("/h/.claude-work", ".claude.json"));
		expect(claudeTarget.agentGuide?.("global", "/p", "/h")?.path).toBe(join("/h/.claude-work", "skills", "astrograph"));
		expect(claudeTarget.configPath("local", "/p", "/h")).toBe(join("/p", ".mcp.json"));
		expect(codexTarget.configPath("global", "/p", "/h")).toBe(join("/h/codex-work", "config.toml"));
		expect(codexTarget.agentGuide?.("global", "/p", "/h")?.path).toBe(join("/h/codex-work", "skills", "astrograph"));
	});
});
