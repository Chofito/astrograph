import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname } from "node:path";
import type { CliContext, CliRunResult } from "../util";
import { booleanValue, CliError, ok, parseCommandArgs, stringValue, style, symbols } from "../util";
import {
	type AgentGuideResult,
	installAgentGuide,
	isAgentGuideInstalled,
	resolveAgentGuideSource,
} from "./agent-guide";
import { confirm } from "./prompt";
import { resolveCommand } from "./resolve-command";
import type { AgentGuideLink, Location, McpEntry, Target } from "./target";
import { ALL_TARGET_IDS, getTarget } from "./targets/all";

const INSTALL_USAGE = `Usage: astrograph install [options]

Register the MCP server and the agent guide with Claude Code, Cursor, Codex and
opencode. Shows the plan and asks before it writes.

Options:
  -t, --target <ids>           Comma-separated agents: ${ALL_TARGET_IDS.join(", ")} (default: all)
  -l, --location <where>       global (default) or local, for the current directory only
      --command <command>      Command that the agents run (default: this binary)
  -y, --yes                    Write without asking
      --print-config <target>  Print the resulting configuration file of one agent and write nothing`;

interface Plan {
	target: Target;
	path: string;
	doc: unknown;
	newDoc: unknown;
	alreadyInstalled: boolean;
	guide: AgentGuideLink | undefined;
	guideInstalled: boolean;
	skip: boolean;
	skipReason?: string;
}

async function writeConfig(filePath: string, content: string, backup: boolean): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	if (backup && existsSync(filePath)) {
		await Bun.write(`${filePath}.bak`, Bun.file(filePath));
	}
	await Bun.write(filePath, content);
}

function shouldBackup(target: Target, location: Location): boolean {
	return target.id === "claude" && location === "global";
}

export async function runInstall(args: string[], ctx: CliContext): Promise<CliRunResult> {
	return runInstallCore(args, ctx, homedir());
}

export async function runInstallCore(args: string[], ctx: CliContext, homeDir: string): Promise<CliRunResult> {
	const parsed = parseCommandArgs(args, {
		target: { type: "string", short: "t" },
		location: { type: "string", short: "l" },
		command: { type: "string" },
		yes: { type: "boolean", short: "y" },
		"print-config": { type: "string" },
	});
	if (booleanValue(parsed.values, "help")) return ok(INSTALL_USAGE);

	const targetArg = stringValue(parsed.values, "target");
	const targetIds = targetArg ? targetArg.split(",").map((s) => s.trim()) : ALL_TARGET_IDS;

	const targets: Target[] = [];
	for (const id of targetIds) {
		const t = getTarget(id);
		if (!t) throw new CliError(`Unknown target: ${id}. Valid targets: ${ALL_TARGET_IDS.join(", ")}`);
		targets.push(t);
	}

	const locationArg = stringValue(parsed.values, "location");
	if (locationArg !== undefined && locationArg !== "global" && locationArg !== "local") {
		throw new CliError('--location must be "global" or "local"');
	}
	const location: Location = (locationArg as Location | undefined) ?? "global";

	const resolved = resolveCommand(stringValue(parsed.values, "command"));
	const mcpEntry: McpEntry = { command: resolved.command, args: resolved.args };
	const guideSource = resolveAgentGuideSource({ cwd: ctx.cwd });

	// --print-config <target>: dry-run, prints the full merged file, writes nothing
	const printConfigId = stringValue(parsed.values, "print-config");
	if (printConfigId !== undefined) {
		const t = getTarget(printConfigId);
		if (!t)
			throw new CliError(`Unknown target for --print-config: ${printConfigId}. Valid: ${ALL_TARGET_IDS.join(", ")}`);
		const filePath = t.configPath(location, ctx.cwd, homeDir);
		const doc = await t.read(filePath);
		const newDoc = t.hasEntry(doc) ? doc : t.upsert(doc, mcpEntry);
		const serialized = t.serialize(newDoc);
		const header = `${style.bold(t.label)} (${location})  ${style.path(filePath)}`;
		return ok(`${header}\n\n${serialized}`);
	}

	// Build plan
	const plans: Plan[] = [];
	for (const t of targets) {
		if (!t.supportsLocation(location)) {
			plans.push({
				target: t,
				path: "",
				doc: null,
				newDoc: null,
				alreadyInstalled: false,
				guide: undefined,
				guideInstalled: false,
				skip: true,
				skipReason: `--location ${location} not supported (global only)`,
			});
			continue;
		}
		const path = t.configPath(location, ctx.cwd, homeDir);
		const doc = await t.read(path);
		const alreadyInstalled = t.hasEntry(doc);
		const newDoc = alreadyInstalled ? doc : t.upsert(doc, mcpEntry);
		const guide = t.agentGuide?.(location, ctx.cwd, homeDir);
		plans.push({
			target: t,
			path,
			doc,
			newDoc,
			alreadyInstalled,
			guide,
			guideInstalled: guide === undefined ? true : isAgentGuideInstalled(guide, guideSource),
			skip: false,
		});
	}

	const toWrite = plans.filter((p) => !p.skip && (!p.alreadyInstalled || !p.guideInstalled));

	// All already configured
	if (toWrite.length === 0) {
		const lines = plans.map((p) => {
			if (p.skip) return style.warn(`${p.target.label}  ${p.skipReason ?? "skipped"}`);
			return style.info(`${p.target.label}  ${style.path(p.path)}  already configured`);
		});
		return ok(lines.join("\n"));
	}

	if (booleanValue(parsed.values, "yes")) {
		const guideResults = new Map<Target, AgentGuideResult>();
		for (const p of toWrite) {
			if (!p.alreadyInstalled) {
				await writeConfig(p.path, p.target.serialize(p.newDoc), shouldBackup(p.target, location));
			}
			if (p.guide !== undefined) {
				guideResults.set(p.target, await installAgentGuide(p.guide, guideSource));
			}
		}
		const lines = plans.map((p) => {
			if (p.skip) return style.warn(`${p.target.label}  ${p.skipReason ?? "skipped"}`);
			return installLine(p, guideResults.get(p.target));
		});
		return ok(lines.join("\n"));
	}

	// Interactive: print plan, ask confirm, execute, return result via ok()
	const planLines: string[] = [`Install plan (${location}):\n`];
	for (const p of plans) {
		if (p.skip) {
			planLines.push(`  ${style.warn(p.target.label)}  ${style.dim(p.skipReason ?? "skipped")}`);
		} else if (p.alreadyInstalled) {
			const guideText = p.guideInstalled ? "already configured" : "install agent guide";
			planLines.push(`  ${style.success(p.target.label)}  ${style.path(p.path)}  ${style.dim(guideText)}`);
		} else {
			const action = p.guideInstalled ? "add astrograph" : "add astrograph + agent guide";
			planLines.push(`  ${style.info(p.target.label)}  ${style.path(p.path)}  ${symbols.arrow} ${action}`);
		}
	}
	planLines.push(`\n${style.dim(`${toWrite.length} target(s) will be configured.`)}`);
	process.stdout.write(`${planLines.join("\n")}\n\n`);

	const confirmed = await confirm("Proceed?");
	if (!confirmed) return ok(style.warn("Aborted."));

	const guideResults = new Map<Target, AgentGuideResult>();
	for (const p of toWrite) {
		if (!p.alreadyInstalled) {
			await writeConfig(p.path, p.target.serialize(p.newDoc), shouldBackup(p.target, location));
		}
		if (p.guide !== undefined) {
			guideResults.set(p.target, await installAgentGuide(p.guide, guideSource));
		}
	}

	const resultLines = plans.filter((p) => !p.skip).map((p) => installLine(p, guideResults.get(p.target)));
	return ok(resultLines.join("\n"));
}

function installLine(plan: Plan, guideResult: AgentGuideResult | undefined): string {
	const main = plan.alreadyInstalled
		? `${plan.target.label}  ${style.path(plan.path)}  already configured`
		: `${plan.target.label}  ${style.path(plan.path)}`;

	const guide = formatGuideResult(guideResult, plan.guideInstalled);
	if (plan.alreadyInstalled && guide === undefined) return style.info(main);
	if (guide === undefined) return style.success(main);
	return style.success(`${main}  ${symbols.bullet} ${guide}`);
}

function formatGuideResult(result: AgentGuideResult | undefined, wasInstalled: boolean): string | undefined {
	if (result === undefined) return wasInstalled ? "agent guide already installed" : undefined;
	if (result.action === "installed") return `agent guide installed: ${style.path(result.path)}`;
	if (result.action === "updated") return `agent guide updated: ${style.path(result.path)}`;
	if (result.action === "linked") return `agent guide linked: ${style.path(result.path)}`;
	if (result.action === "unchanged") return "agent guide already installed";
	if (result.action === "skipped") return `agent guide skipped: ${result.reason ?? result.path}`;
	return undefined;
}
