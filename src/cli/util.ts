import { basename } from "node:path";
import { parseArgs } from "node:util";
import pc from "picocolors";

export interface CliContext {
	cwd: string;
}

export interface CliRunResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

export class CliError extends Error {
	constructor(
		message: string,
		readonly exitCode = 1,
	) {
		super(message);
		this.name = "CliError";
	}
}

export function ok(stdout = ""): CliRunResult {
	return { exitCode: 0, stdout: stdout === "" || stdout.endsWith("\n") ? stdout : `${stdout}\n`, stderr: "" };
}

export const style = {
	bold: pc.bold,
	dim: pc.dim,
	info: pc.cyan,
	path: pc.underline,
	success: pc.green,
	warn: pc.yellow,
	error: pc.red,
};

export const symbols = { arrow: "→", bullet: "•" };

type OptionConfig = Record<string, { type: "string" | "boolean"; short?: string; multiple?: boolean }>;

export interface ParsedArgs {
	values: Record<string, string | boolean | (string | boolean)[] | undefined>;
	positionals: string[];
}

/** Every command has `--help` and `-h`. They win over the other options, even wrong ones, so check `help` first. */
export function parseCommandArgs(args: string[], options: OptionConfig = {}): ParsedArgs {
	if (asksForHelp(args, options)) return { values: { help: true }, positionals: [] };
	try {
		const parsed = parseArgs({
			args,
			options: { ...options, help: { type: "boolean", short: "h" } },
			allowPositionals: true,
			strict: true,
		});
		return { values: parsed.values as ParsedArgs["values"], positionals: parsed.positionals };
	} catch (error) {
		throw new CliError(`${error instanceof Error ? error.message : String(error)}\nUse --help for usage.`);
	}
}

/** What follows `--` is a name, not an option. */
export function asksForHelp(args: string[], options: OptionConfig = {}): boolean {
	for (const arg of args) {
		if (arg === "--") break;
		if (arg === "--help") return true;
		if (!arg.startsWith("-") || arg.startsWith("--")) continue;
		// A string option consumes the rest of its token, e.g. the h in -phome.
		for (const flag of arg.slice(1)) {
			if (flag === "h") return true;
			if (!Object.values(options).some((o) => o.short === flag && o.type === "boolean")) break;
		}
	}
	return false;
}

export function stringValue(values: ParsedArgs["values"], name: string): string | undefined {
	const value = values[name];
	return typeof value === "string" ? value : undefined;
}

export function stringListValue(values: ParsedArgs["values"], name: string): string[] {
	const value = values[name];
	if (typeof value === "string") return [value];
	if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
	return [];
}

export function booleanValue(values: ParsedArgs["values"], name: string): boolean {
	return values[name] === true;
}

/** Absolute path of the compiled binary, or undefined when running from source under Bun. */
export function selfBinaryPath(): string | undefined {
	const entry = process.argv[1];
	if (entry && /^(?:\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(entry)) return process.execPath;
	if (entry && /\.(?:tsx?|jsx?|mjs|cjs)$/.test(entry)) return undefined;
	const exec = basename(process.execPath ?? "").replace(/\.exe$/i, "");
	return ["bun", "bun-debug", "bunx", "node"].includes(exec) ? undefined : process.execPath;
}
