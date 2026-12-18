import { resolve } from "node:path";
import { Project, type SymbolInfo } from "../core";
import {
	type BindingsDocument,
	type BindingsResolution,
	type ResolvedBindingEntry,
	type ReverseBindingLookup,
	resolveBindings,
	reverseLookupBindings,
	type SpecDiagnostic,
	type SpecValidationSuccess,
	validateBindingsFile,
	validateSpecFile,
} from "../spec";
import {
	booleanValue,
	type CliContext,
	CliError,
	type CliRunResult,
	ok,
	parseCommandArgs,
	stringValue,
	style,
	symbols,
} from "./util";

const SPEC_USAGE = `Usage: astrograph spec <subcommand> [args]

Experimental rule specifications and operation bindings.

Subcommands
  validate <file>         validate a YAML rule spec and report planned cases (no index required)
  bindings <file>         resolve operation-to-symbol bindings or reverse-lookup an entry symbol

Run \`astrograph spec <subcommand> --help\` for options.`;

const VALIDATE_USAGE = `Usage: astrograph spec validate <file>

Validate a versioned YAML rule spec (JSON-compatible subset) without requiring
source files, an index, or network access. Reports planned cases with no
implementation evidence and never writes to disk.`;

const BINDINGS_USAGE = `Usage: astrograph spec bindings <spec-file> [options]

Resolve a separate, optional operation-to-symbol bindings file against the
current code graph, or reverse-lookup which operations and rules map to a
qualified entry symbol. Static links only — never behavioral evidence.

Options:
  -b, --bindings <file>   Separate YAML bindings file (optional; omit to inspect unbound operations)
  -s, --symbol <ref>      Reverse lookup from a path-qualified symbol (e.g. src/core/graph.ts:Graph.callers)
  -p, --path <dir>        Project directory (default: nearest indexed parent of cwd)`;

export async function runSpec(args: string[], ctx: CliContext): Promise<CliRunResult> {
	const [subcommand, ...rest] = args;
	if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
		return ok(SPEC_USAGE);
	}
	if (subcommand === "validate") {
		return runSpecValidate(rest, ctx);
	}
	if (subcommand === "bindings") {
		return await runSpecBindings(rest, ctx);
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
		stderr: `${formatInvalidResult("spec", result.diagnostics)}\n`,
	};
}

async function runSpecBindings(args: string[], ctx: CliContext): Promise<CliRunResult> {
	const parsed = parseCommandArgs(args, {
		help: { type: "boolean", short: "h" },
		bindings: { type: "string", short: "b" },
		symbol: { type: "string", short: "s" },
		path: { type: "string", short: "p" },
	});
	if (booleanValue(parsed.values, "help")) return ok(BINDINGS_USAGE);

	if (parsed.positionals.length === 0) {
		throw new CliError(`missing <spec-file>\n\n${BINDINGS_USAGE}`);
	}
	if (parsed.positionals.length > 1) {
		throw new CliError(`unexpected argument "${parsed.positionals[1]}"\n\n${BINDINGS_USAGE}`);
	}

	const specInput = parsed.positionals[0] as string;
	const specResult = validateSpecFile(resolve(ctx.cwd, specInput), specInput);
	if (!specResult.ok) {
		return {
			exitCode: 1,
			stdout: "",
			stderr: `${formatInvalidResult("spec", specResult.diagnostics)}\n`,
		};
	}

	const bindingsInput = stringValue(parsed.values, "bindings");
	let bindingsDoc: BindingsDocument | undefined;
	if (bindingsInput !== undefined) {
		const bindingsResult = validateBindingsFile(resolve(ctx.cwd, bindingsInput), bindingsInput);
		if (!bindingsResult.ok) {
			return {
				exitCode: 1,
				stdout: "",
				stderr: `${formatInvalidResult("bindings", bindingsResult.diagnostics)}\n`,
			};
		}
		bindingsDoc = bindingsResult.document;
	}

	const targetSymbol = stringValue(parsed.values, "symbol");
	const projectPath = stringValue(parsed.values, "path");
	const needsIndex = targetSymbol !== undefined || (bindingsDoc !== undefined && bindingsDoc.bindings.length > 0);

	if (!needsIndex) {
		const resolution = resolveBindings({
			spec: specResult.document,
			specFile: specInput,
			bindings: bindingsDoc,
			bindingsFile: bindingsInput,
		});
		return ok(formatBindingsResolution(resolution));
	}

	const project = Project.find(projectPath ? resolve(ctx.cwd, projectPath) : ctx.cwd);
	try {
		await project.sync();
		if (targetSymbol !== undefined) {
			const reverse = reverseLookupBindings({
				graph: project.graph,
				spec: specResult.document,
				bindings: bindingsDoc,
				target: targetSymbol,
			});
			return ok(formatReverseLookup(reverse, specInput, bindingsInput));
		}
		const resolution = resolveBindings({
			spec: specResult.document,
			specFile: specInput,
			bindings: bindingsDoc,
			bindingsFile: bindingsInput,
			graph: project.graph,
		});
		return ok(formatBindingsResolution(resolution));
	} finally {
		project.close();
	}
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

function formatBindingsResolution(resolution: BindingsResolution): string {
	const counts = { bound: 0, unbound: 0, missing: 0, ambiguous: 0 };
	for (const op of resolution.operations) counts[op.status]++;

	const headerSource = resolution.bindingsFile
		? `${resolution.specFile ?? "spec"} + ${resolution.bindingsFile}`
		: `${resolution.specFile ?? "spec"} (no bindings file)`;
	const lines = [
		`${style.bold("bindings")} — ${headerSource}`,
		style.dim(
			`  ${counts.bound} bound · ${counts.unbound} unbound · ${counts.missing} missing · ${counts.ambiguous} ambiguous · static links only (no behavioral evidence)`,
		),
	];

	for (const op of resolution.operations) {
		lines.push("");
		lines.push(`operation ${style.bold(op.operation.id)} [${op.status}] — ${op.operation.title}`);
		const ruleList = op.rules.length > 0 ? op.rules.map((r) => r.id).join(", ") : "(no rules)";
		lines.push(`  rules: ${ruleList}`);
		if (op.entries.length === 0) {
			lines.push("  binding: unbound (no entry-point mapping; planned, no evidence)");
			continue;
		}
		for (const entry of op.entries) {
			lines.push(...formatEntryLines(entry, "  "));
		}
	}

	if (resolution.extraBindings.length > 0) {
		lines.push("");
		lines.push("unreferenced bindings (operation not declared in spec):");
		for (const extra of resolution.extraBindings) {
			lines.push(`  operation ${extra.operation} [${extra.status}]`);
			lines.push(...formatEntryLines(extra, "    "));
		}
	}

	return lines.join("\n");
}

function formatEntryLines(entry: ResolvedBindingEntry, indent: string): string[] {
	const lines: string[] = [];
	if (entry.status === "bound" && entry.symbol) {
		lines.push(`${indent}${symbols.bullet} bound -> ${formatSymbolLocation(entry.symbol)} (static link, no evidence)`);
		return lines;
	}
	lines.push(`${indent}${symbols.bullet} ${entry.status}: ${entry.target}${entry.reason ? ` — ${entry.reason}` : ""}`);
	if (entry.candidates.length > 0) {
		lines.push(`${indent}  candidates:`);
		for (const cand of entry.candidates) {
			lines.push(`${indent}    - ${formatSymbolLocation(cand)}`);
		}
	}
	return lines;
}

function formatReverseLookup(reverse: ReverseBindingLookup, specFile: string, bindingsFile?: string): string {
	const source = bindingsFile ? `${specFile} + ${bindingsFile}` : `${specFile} (no bindings file)`;
	const lines = [
		`${style.bold("reverse lookup")} — ${reverse.query} (${source})`,
		style.dim("  static links only (no behavioral evidence)"),
	];

	if (reverse.status !== "resolved" || !reverse.symbol) {
		lines.push("");
		lines.push(`status: ${reverse.status}${reverse.reason ? ` — ${reverse.reason}` : ""}`);
		if (reverse.candidates.length > 0) {
			lines.push("candidates:");
			for (const cand of reverse.candidates) {
				lines.push(`  - ${formatSymbolLocation(cand)}`);
			}
		}
		return lines.join("\n");
	}

	lines.push("");
	lines.push(`symbol: ${formatSymbolLocation(reverse.symbol)}`);
	if (reverse.operations.length === 0) {
		lines.push("operations: none (unmapped)");
		lines.push("rules: none");
		return lines.join("\n");
	}

	lines.push("operations:");
	for (const op of reverse.operations) {
		lines.push(`  ${symbols.bullet} ${op.id}${op.title ? ` — ${op.title}` : ""}`);
	}
	lines.push("rules:");
	if (reverse.rules.length === 0) {
		lines.push("  none");
	} else {
		for (const rule of reverse.rules) {
			lines.push(`  ${symbols.bullet} ${rule.id} — ${rule.title} [${rule.operations.join(", ")}]`);
		}
	}
	return lines.join("\n");
}

function formatSymbolLocation(sym: SymbolInfo): string {
	return `${sym.path}:${sym.qualifiedName} (${sym.kind}, ${sym.path}:${sym.startLine}-${sym.endLine})`;
}

function formatInvalidResult(kind: "spec" | "bindings", diagnostics: SpecDiagnostic[]): string {
	const header = `${style.error("error:")} ${kind} validation failed (${plural(diagnostics.length, "error")})`;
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
