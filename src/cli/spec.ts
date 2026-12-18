import { resolve } from "node:path";
import { type SpecDiagnostic, type SpecValidationSuccess, validateSpecFile } from "../spec";
import {
	booleanValue,
	type CliContext,
	CliError,
	type CliRunResult,
	ok,
	parseCommandArgs,
	style,
	symbols,
} from "./util";

const SPEC_USAGE = `Usage: astrograph spec <subcommand> [args]

Experimental rule specifications (no source files or index required).

Subcommands
  validate <file>         validate a YAML rule spec and report planned cases

Run \`astrograph spec <subcommand> --help\` for options.`;

const VALIDATE_USAGE = `Usage: astrograph spec validate <file>

Validate a versioned YAML rule spec (JSON-compatible subset) without requiring
source files, an index, or network access. Reports planned cases with no
implementation evidence and never writes to disk.`;

export function runSpec(args: string[], ctx: CliContext): CliRunResult {
	const [subcommand, ...rest] = args;
	if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
		return ok(SPEC_USAGE);
	}
	if (subcommand === "validate") {
		return runSpecValidate(rest, ctx);
	}
	throw new CliError(`unknown spec subcommand "${subcommand}"\n\n${SPEC_USAGE}`);
}

function runSpecValidate(args: string[], ctx: CliContext): CliRunResult {
	const parsed = parseCommandArgs(args, { help: { type: "boolean", short: "h" } });
	if (booleanValue(parsed.values, "help")) return ok(VALIDATE_USAGE);

	if (parsed.positionals.length === 0) {
		throw new CliError(`missing <file>\n\n${VALIDATE_USAGE}`);
	}
	if (parsed.positionals.length > 1) {
		throw new CliError(`unexpected argument "${parsed.positionals[1]}"\n\n${VALIDATE_USAGE}`);
	}

	const inputPath = parsed.positionals[0] as string;
	const resolvedPath = resolve(ctx.cwd, inputPath);
	const result = validateSpecFile(resolvedPath, inputPath);

	if (result.ok) {
		return ok(formatValidResult(result));
	}

	return {
		exitCode: 1,
		stdout: "",
		stderr: `${formatInvalidResult(result.diagnostics)}\n`,
	};
}

function formatValidResult(result: SpecValidationSuccess): string {
	const { document, file, plannedChecks } = result;
	const opCount = document.operations.length;
	const ruleCount = document.rules.length;
	const exampleCount = plannedChecks.length;
	const totalChecks = plannedChecks.reduce((sum, check) => sum + check.operations.length, 0);

	const lines = [
		`${style.success("✓")} ${file} (spec v${document.version}) — valid`,
		style.dim(
			`  ${plural(opCount, "operation")} · ${plural(ruleCount, "rule")} · ${plural(exampleCount, "example")} · ${plural(totalChecks, "planned check")} · no implementation evidence`,
		),
	];

	for (const rule of document.rules) {
		lines.push("");
		lines.push(`rule ${style.bold(rule.id)} — ${rule.title}`);
		lines.push(`  operations: ${rule.operations.join(", ")}`);
		lines.push("  examples (planned, no evidence):");
		for (const example of rule.examples) {
			const ops = example.operation ? [example.operation] : rule.operations;
			lines.push(`    ${symbols.bullet} ${example.name} [${ops.join(", ")}]`);
		}
	}

	return lines.join("\n");
}

function formatInvalidResult(diagnostics: SpecDiagnostic[]): string {
	const header = `${style.error("error:")} spec validation failed (${plural(diagnostics.length, "error")})`;
	const lines = [header];
	for (const d of diagnostics) {
		const loc = d.location ? `:${d.location.line}:${d.location.col}` : "";
		const ptr = d.pointer ? ` ${d.pointer}:` : "";
		lines.push(`  ${d.file}${loc} [${d.stage}]${ptr} ${d.message}`);
	}
	return lines.join("\n");
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
