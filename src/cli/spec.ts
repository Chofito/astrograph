import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { findProjectRoot, loadConfig, Project, type SymbolInfo } from "../core";
import {
	type BindingsDocument,
	type BindingsResolution,
	type CaseEvaluation,
	canonicalJson,
	compareRules,
	computeSourceRevision,
	diffDirectoryFiles,
	type EvidenceDocument,
	type EvidenceEvaluation,
	evaluateEvidence,
	extractGitRefToTemp,
	findBaselineFile,
	findNotCompared,
	formatChangeReview,
	type JsonValue,
	listGitChangedFiles,
	normalizePath,
	type ResolvedBindingEntry,
	type ReverseBindingLookup,
	ReviewBaselineError,
	readGitFileAtRef,
	renderRules,
	resolveBindings,
	resolveGitCommit,
	reverseLookupBindings,
	reviewChange,
	type SpecDiagnostic,
	type SpecValidationSuccess,
	type ViewDifference,
	validateBindingsFile,
	validateBindingsSource,
	validateEvidenceFile,
	validateSpecFile,
	validateSpecSource,
} from "../spec";
import {
	booleanValue,
	type CliContext,
	CliError,
	type CliRunResult,
	ok,
	parseCommandArgs,
	stringListValue,
	stringValue,
	style,
	symbols,
} from "./util";

const SPEC_USAGE = `Usage: astrograph spec <subcommand> [args]

Experimental rule specifications and operation bindings.

Subcommands
  validate <file>         validate a YAML rule spec and report planned cases (no index required)
  render <file>           print the rules as Markdown, or compare a Markdown file with them
  bindings <file>         resolve operation-to-symbol bindings or reverse-lookup an entry symbol
  check <file>            compare approved examples against independent, revision-specific observations
  review <file>           compare an explicit baseline with a proposed revision and report drift

Run \`astrograph spec <subcommand> --help\` for options.`;

const VALIDATE_USAGE = `Usage: astrograph spec validate <file>

Validate a versioned YAML rule spec (JSON-compatible subset) without requiring
source files, an index, or network access. Reports planned cases with no
implementation evidence and never writes to disk.`;

const RENDER_USAGE = `Usage: astrograph spec render <file> [--compare <markdown-file>]

Print the rules of a spec as Markdown: id, title, reason, operations and a table
with the input and expected result of each example. The examples are expectations;
nothing is executed. Needs no index and never writes a file.

Options:
      --compare <markdown-file>  Compare this file with the rendered rules instead of printing them.
                                 Exits 1 and names each rule and case that differs. Line endings
                                 and final newlines are ignored.`;

const BINDINGS_USAGE = `Usage: astrograph spec bindings <spec-file> [options]

Resolve a separate, optional operation-to-symbol bindings file against the
current code graph, or reverse-lookup which operations and rules map to a
qualified entry symbol. Static links only — never behavioral evidence.

Options:
  -b, --bindings <file>   Separate YAML bindings file (optional; omit to inspect unbound operations)
  -s, --symbol <ref>      Reverse lookup from a path-qualified symbol (e.g. src/core/graph.ts:Graph.callers)
  -p, --path <dir>        Project directory (default: nearest index within this checkout)`;

const CHECK_USAGE = `Usage: astrograph spec check <spec-file> [options]

Compare approved examples in a rule spec against independent, revision-specific
observations produced by an external test harness. Never executes commands from
specs and never modifies project files. Exits 0 only when every case passes on
the current spec and source revisions.

Options:
  -e, --evidence <file>   Observation evidence file (JSON or YAML; omit to report all cases missing)
  -p, --path <dir>        Project directory for source revision identity (default: cwd)
      --source-rev <rev>  Explicit source revision string (overrides computed revision)`;

const REVIEW_USAGE = `Usage: astrograph spec review <spec-file> [options]

Compare an explicit baseline against the proposed revision over declared
operations, reusing static impact and revision-specific observations. Produces
a local, bounded text report grouped by rule and operation without changing the
checked-out branch or posting results.

Options:
      --base <ref>            Git baseline ref (e.g. main, HEAD~1); read-only via git cat-file/archive
      --base-dir <dir>        Explicit local directory for the baseline revision (alternative to --base)
      --base-spec <file>      Explicit baseline spec file (defaults to same relative path in baseline)
      --base-bindings <file>  Explicit baseline bindings file (defaults to same relative path in baseline)
  -b, --bindings <file>       Proposed bindings YAML file (optional)
  -e, --evidence <file>       Proposed observation evidence file (optional)
      --scope <path>          Declared scope file or directory prefix (repeatable)
      --changed <file>        Explicit changed file path (repeatable; auto-detected from git or --base-dir)
      --doc <file>            Relevant decision or doc pointer (repeatable)
  -p, --path <dir>            Proposed project directory (default: cwd)
      --source-rev <rev>      Explicit proposed source revision (overrides computed revision)
      --depth <n>             Reverse impact depth (default: 3)
      --max-tokens <n>        Approximate token budget for the report (default: 3000)`;

export async function runSpec(args: string[], ctx: CliContext): Promise<CliRunResult> {
	const [subcommand, ...rest] = args;
	if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
		return ok(SPEC_USAGE);
	}
	if (subcommand === "validate") {
		return runSpecValidate(rest, ctx);
	}
	if (subcommand === "render") {
		return runSpecRender(rest, ctx);
	}
	if (subcommand === "bindings") {
		return await runSpecBindings(rest, ctx);
	}
	if (subcommand === "check") {
		return runSpecCheck(rest, ctx);
	}
	if (subcommand === "review") {
		return await runSpecReview(rest, ctx);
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

function runSpecRender(args: string[], ctx: CliContext): CliRunResult {
	const parsed = parseCommandArgs(args, {
		help: { type: "boolean", short: "h" },
		compare: { type: "string", multiple: true },
	});
	if (booleanValue(parsed.values, "help")) return ok(RENDER_USAGE);

	if (parsed.positionals.length === 0) {
		throw new CliError(`missing <file>\n\n${RENDER_USAGE}`);
	}
	if (parsed.positionals.length > 1) {
		throw new CliError(`unexpected argument "${parsed.positionals[1]}"\n\n${RENDER_USAGE}`);
	}

	const [documentInput, ...otherDocuments] = stringListValue(parsed.values, "compare");
	if (otherDocuments.length > 0) throw new CliError("--compare takes one file; run the command once for each");

	const specInput = parsed.positionals[0] as string;
	const result = validateSpecFile(resolve(ctx.cwd, specInput), specInput);
	if (!result.ok) {
		return { exitCode: 1, stdout: "", stderr: `${formatInvalidResult("spec", result.diagnostics)}\n` };
	}

	const rendered = renderRules(result.document);
	if (documentInput === undefined) return ok(rendered);

	let supplied: string;
	try {
		const documentPath = resolve(ctx.cwd, documentInput);
		if (!statSync(documentPath).isFile()) throw new Error("not a regular file");
		supplied = readFileSync(documentPath, "utf8");
	} catch (error) {
		throw new CliError(`cannot read ${documentInput}: ${error instanceof Error ? error.message : String(error)}`);
	}
	const differences = compareRules(rendered, supplied);
	return {
		exitCode: differences.length === 0 ? 0 : 1,
		stdout: `${formatViewDifferences(differences, documentInput, specInput)}\n`,
		stderr: "",
	};
}

const MAX_VIEW_DIFFERENCES = 20;

function formatViewDifferences(differences: ViewDifference[], document: string, spec: string): string {
	if (differences.length === 0) return `${style.success("[current]")} ${document} shows the rules in ${spec}`;

	const lines = [
		`${style.warn("[stale]")} ${document} does not show the rules in ${spec} (${plural(differences.length, "difference")})`,
	];
	for (const d of differences.slice(0, MAX_VIEW_DIFFERENCES)) {
		const note = d.note ? `: ${d.note}` : "";
		lines.push(`  ${d.where}${note}${d.line ? ` (line ${d.line})` : ""}`);
		if (d.document !== undefined) lines.push(`    document: ${d.document}`);
		if (d.spec !== undefined) lines.push(`    spec:     ${d.spec}`);
	}
	const rest = differences.length - MAX_VIEW_DIFFERENCES;
	if (rest > 0) lines.push(`  … and ${rest} more`);
	lines.push("To update it, save the output of `astrograph spec render` over it.");
	return lines.join("\n");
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

function runSpecCheck(args: string[], ctx: CliContext): CliRunResult {
	const parsed = parseCommandArgs(args, {
		help: { type: "boolean", short: "h" },
		evidence: { type: "string", short: "e" },
		path: { type: "string", short: "p" },
		"source-rev": { type: "string" },
	});
	if (booleanValue(parsed.values, "help")) return ok(CHECK_USAGE);

	if (parsed.positionals.length === 0) {
		throw new CliError(`missing <spec-file>\n\n${CHECK_USAGE}`);
	}
	if (parsed.positionals.length > 1) {
		throw new CliError(`unexpected argument "${parsed.positionals[1]}"\n\n${CHECK_USAGE}`);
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

	const evidenceInput = stringValue(parsed.values, "evidence");
	let evidenceDoc: EvidenceDocument | undefined;
	if (evidenceInput !== undefined) {
		const evidenceResult = validateEvidenceFile(resolve(ctx.cwd, evidenceInput), evidenceInput);
		if (!evidenceResult.ok) {
			return {
				exitCode: 1,
				stdout: "",
				stderr: `${formatInvalidResult("evidence", evidenceResult.diagnostics)}\n`,
			};
		}
		evidenceDoc = evidenceResult.document;
	}

	const explicitSourceRev = stringValue(parsed.values, "source-rev");
	const projectPath = stringValue(parsed.values, "path");
	const sourceRevision =
		explicitSourceRev ?? computeSourceRevision(projectPath ? resolve(ctx.cwd, projectPath) : ctx.cwd).revision;

	const evaluation = evaluateEvidence({
		spec: specResult.document,
		specFile: specInput,
		sourceRevision,
		evidence: evidenceDoc,
		evidenceFile: evidenceInput,
	});

	return {
		exitCode: evaluation.passed ? 0 : 1,
		stdout: `${formatEvidenceEvaluation(evaluation)}\n`,
		stderr: "",
	};
}

/**
 * The name of `file` inside `root`, to read the same file from a baseline. Containment is decided
 * on physical paths; links below the root keep their names, so the baseline follows its own.
 */
function nameInside(root: string, file: string, error: string): string {
	const base = realpathSync(root);
	const physical = relative(base, realpathSync(file)).replace(/\\/g, "/");
	if (physical === ".." || physical.startsWith("../") || isAbsolute(physical)) throw new CliError(error);
	for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
		if (realpathSync(dir) === base) return relative(dir, file).replace(/\\/g, "/");
	}
	return physical;
}

async function runSpecReview(args: string[], ctx: CliContext): Promise<CliRunResult> {
	const parsed = parseCommandArgs(args, {
		help: { type: "boolean", short: "h" },
		base: { type: "string" },
		"base-dir": { type: "string" },
		"base-spec": { type: "string" },
		"base-bindings": { type: "string" },
		bindings: { type: "string", short: "b" },
		evidence: { type: "string", short: "e" },
		scope: { type: "string", multiple: true },
		changed: { type: "string", multiple: true },
		doc: { type: "string", multiple: true },
		path: { type: "string", short: "p" },
		"source-rev": { type: "string" },
		depth: { type: "string" },
		"max-tokens": { type: "string" },
	});
	if (booleanValue(parsed.values, "help")) return ok(REVIEW_USAGE);

	if (parsed.positionals.length === 0) {
		throw new CliError(`missing <spec-file>\n\n${REVIEW_USAGE}`);
	}
	if (parsed.positionals.length > 1) {
		throw new CliError(`unexpected argument "${parsed.positionals[1]}"\n\n${REVIEW_USAGE}`);
	}

	const baseRef = stringValue(parsed.values, "base");
	const baseDirOpt = stringValue(parsed.values, "base-dir");
	const baseSpecOpt = stringValue(parsed.values, "base-spec");
	const baseBindingsOpt = stringValue(parsed.values, "base-bindings");
	if (baseRef && baseDirOpt) {
		throw new CliError("specify either --base or --base-dir, not both");
	}
	if (!baseRef && !baseDirOpt && !baseSpecOpt) {
		throw new CliError(
			`missing baseline: provide --base <ref>, --base-dir <dir>, or --base-spec <file>\n\n${REVIEW_USAGE}`,
		);
	}

	const proposedDir = resolve(ctx.cwd, stringValue(parsed.values, "path") ?? ".");
	const baseDir = baseDirOpt ? resolve(ctx.cwd, baseDirOpt) : undefined;
	for (const [option, dir] of [
		["--path", proposedDir],
		["--base-dir", baseDir],
	] as const) {
		if (dir && !statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
			throw new CliError(`${option} "${dir}" is not a directory`);
		}
	}
	const depthStr = stringValue(parsed.values, "depth");
	const maxTokensStr = stringValue(parsed.values, "max-tokens");
	const depth = depthStr !== undefined ? Number(depthStr) : 3;
	const maxTokens = maxTokensStr !== undefined ? Number(maxTokensStr) : 3000;
	if (!Number.isFinite(depth) || depth < 1) throw new CliError("--depth must be a positive number");
	if (!Number.isFinite(maxTokens) || maxTokens < 100) throw new CliError("--max-tokens must be at least 100");

	const specInput = parsed.positionals[0] as string;
	const proposedSpecPath = resolve(ctx.cwd, specInput);
	const propSpecRes = validateSpecFile(proposedSpecPath, specInput);
	if (!propSpecRes.ok) {
		return { exitCode: 1, stdout: "", stderr: `${formatInvalidResult("spec", propSpecRes.diagnostics)}\n` };
	}

	const bindingsInput = stringValue(parsed.values, "bindings");
	let propBindingsDoc: BindingsDocument | undefined;
	const proposedBindingsPath = bindingsInput ? resolve(ctx.cwd, bindingsInput) : undefined;
	if (bindingsInput && proposedBindingsPath) {
		const res = validateBindingsFile(proposedBindingsPath, bindingsInput);
		if (!res.ok) {
			return { exitCode: 1, stdout: "", stderr: `${formatInvalidResult("bindings", res.diagnostics)}\n` };
		}
		propBindingsDoc = res.document;
	}

	const evidenceInput = stringValue(parsed.values, "evidence");
	let propEvidenceDoc: EvidenceDocument | undefined;
	if (evidenceInput) {
		const res = validateEvidenceFile(resolve(ctx.cwd, evidenceInput), evidenceInput);
		if (!res.ok) {
			return { exitCode: 1, stdout: "", stderr: `${formatInvalidResult("evidence", res.diagnostics)}\n` };
		}
		propEvidenceDoc = res.document;
	}

	// Only the files that have to be found in the baseline need a name inside the project.
	const specRel = baseSpecOpt
		? ""
		: nameInside(
				proposedDir,
				proposedSpecPath,
				`spec "${specInput}" is outside the project "${proposedDir}"; pass --base-spec <file>`,
			);
	const bindingsRel =
		proposedBindingsPath && !baseBindingsOpt && (baseRef || baseDir)
			? nameInside(
					proposedDir,
					proposedBindingsPath,
					`bindings "${bindingsInput}" is outside the project "${proposedDir}"; pass --base-bindings <file>`,
				)
			: undefined;

	/**
	 * Reads a project file from the baseline. `path` is where it was looked for and `name` how the report cites it.
	 * There is no `result` when the baseline is valid and has nothing there.
	 */
	const readBaseline = <T>(
		kind: "spec" | "bindings",
		file: string,
		rel: string,
		fromFile: (path: string, name: string) => T,
		fromSource: (source: string, name: string) => T,
	): { path: string; name: string; result?: T } => {
		const look = (wanted: string) => {
			if (!baseDir) {
				const found = readGitFileAtRef(proposedDir, baseRef as string, wanted);
				const name = `${baseRef}:${wanted}`;
				const result = found.content === undefined ? undefined : fromSource(found.content, name);
				return { path: `${baseRef}:${found.path}`, name, result };
			}
			const name = `${baseDirOpt}:${wanted}`;
			try {
				const found = findBaselineFile(proposedDir, baseDir, wanted);
				if (found) nameInside(baseDir, found, `baseline ${kind} "${name}" is outside the baseline directory`);
				return { path: name, name, result: found ? fromFile(found, name) : undefined };
			} catch (error) {
				if (error instanceof CliError) throw error;
				throw new ReviewBaselineError(`cannot read "${name}": ${(error as Error).message}`);
			}
		};
		const first = look(rel);
		// A link in the project can be newer than the baseline, which then has the file where the link leads.
		const target = relative(realpathSync(proposedDir), realpathSync(file)).replace(/\\/g, "/");
		if (first.result !== undefined || target === rel) return first;
		const second = look(target);
		return second.result === undefined ? first : second;
	};

	// Load baseline spec. It stays undefined when the baseline is valid but has no such file: a new spec.
	let baseSpecRes: ReturnType<typeof validateSpecFile> | undefined;
	let baseSpecDisplay: string;
	if (baseSpecOpt) {
		baseSpecDisplay = baseSpecOpt;
		baseSpecRes = validateSpecFile(resolve(ctx.cwd, baseSpecOpt), baseSpecOpt);
	} else {
		const found = readBaseline("spec", proposedSpecPath, specRel, validateSpecFile, validateSpecSource);
		baseSpecRes = found.result;
		baseSpecDisplay = found.result ? found.name : found.path;
	}
	if (baseSpecRes && !baseSpecRes.ok) {
		return { exitCode: 1, stdout: "", stderr: `${formatInvalidResult("spec", baseSpecRes.diagnostics)}\n` };
	}

	// Load optional baseline bindings.
	let baseBindingsRes: ReturnType<typeof validateBindingsFile> | undefined;
	let baseBindingsDisplay: string | undefined;
	if (baseBindingsOpt) {
		baseBindingsDisplay = baseBindingsOpt;
		baseBindingsRes = validateBindingsFile(resolve(ctx.cwd, baseBindingsOpt), baseBindingsOpt);
	} else if (proposedBindingsPath && bindingsRel) {
		const found = readBaseline(
			"bindings",
			proposedBindingsPath,
			bindingsRel,
			validateBindingsFile,
			validateBindingsSource,
		);
		baseBindingsRes = found.result;
		baseBindingsDisplay = found.path;
	}
	if (baseBindingsRes && !baseBindingsRes.ok) {
		return { exitCode: 1, stdout: "", stderr: `${formatInvalidResult("bindings", baseBindingsRes.diagnostics)}\n` };
	}

	const explicitChanged = stringListValue(parsed.values, "changed");
	const changedFiles =
		explicitChanged.length > 0
			? explicitChanged
			: baseRef
				? listGitChangedFiles(proposedDir, baseRef)
				: baseDir
					? diffDirectoryFiles(baseDir, proposedDir)
					: undefined;

	const proposedSourceRev = stringValue(parsed.values, "source-rev") ?? computeSourceRevision(proposedDir).revision;

	let proposedProject: Project | undefined;
	let baseProject: Project | undefined;
	let baseCleanup: (() => void) | undefined;
	let baselineSourceRev: string | undefined;
	let uncompared: ReturnType<typeof findNotCompared> | undefined;

	try {
		// An index above the project names files from its own root, so the same path would be another file.
		const proposedRoot = findProjectRoot(proposedDir);
		if (proposedRoot && proposedRoot === realpathSync(proposedDir)) {
			proposedProject = Project.open(proposedRoot);
			await proposedProject.sync();
		}

		// The baseline code is only read to compare it with the project's index.
		if (baseRef && proposedProject) {
			const extracted = extractGitRefToTemp(proposedDir, baseRef);
			baselineSourceRev = extracted.revision;
			baseCleanup = extracted.cleanup;
			baseProject = Project.open(extracted.dir, { create: true });
			// Both sides follow the rules of the project, or code that only one of them skips would look removed.
			const config = loadConfig(proposedDir);
			await baseProject.sync({ config, files: extracted.files });
			uncompared = findNotCompared(proposedDir, config, proposedProject.graph, baseProject.graph, extracted);
			// What a link shows changes with its target, which is the only one that Git names.
			const changed = new Set(changedFiles?.map(normalizePath));
			for (const { path, target } of extracted.links) if (changed.has(target)) changedFiles?.push(path);
		} else if (baseRef) {
			baselineSourceRev = `git:${resolveGitCommit(proposedDir, baseRef)}`;
		} else if (baseDir) {
			baselineSourceRev = computeSourceRevision(baseDir).revision;
			const baseRoot = findProjectRoot(baseDir);
			if (proposedProject && baseRoot && baseRoot === realpathSync(baseDir)) {
				baseProject = Project.open(baseRoot);
				await baseProject.sync();
			}
		}

		const report = reviewChange({
			baseline: {
				label: baseRef ?? baseDirOpt ?? baseSpecDisplay,
				spec: baseSpecRes?.document,
				specFile: baseSpecDisplay,
				specSourceMap: baseSpecRes?.sourceMap,
				bindings: baseBindingsRes?.document,
				bindingsFile: baseBindingsDisplay,
				graph: baseProject?.graph,
				sourceRevision: baselineSourceRev,
			},
			proposed: {
				label: stringValue(parsed.values, "path") ?? "working-tree",
				spec: propSpecRes.document,
				specFile: specInput,
				specSourceMap: propSpecRes.sourceMap,
				bindings: propBindingsDoc,
				bindingsFile: bindingsInput,
				graph: proposedProject?.graph,
				sourceRevision: proposedSourceRev,
				evidence: propEvidenceDoc,
				evidenceFile: evidenceInput,
			},
			changedFiles,
			...uncompared,
			declaredScope: stringListValue(parsed.values, "scope"),
			docs: stringListValue(parsed.values, "doc"),
			depth,
		});

		return ok(formatChangeReview(report, maxTokens));
	} finally {
		proposedProject?.close();
		baseProject?.close();
		baseCleanup?.();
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

function formatEvidenceEvaluation(ev: EvidenceEvaluation): string {
	const source = ev.evidenceFile
		? `${ev.specFile ?? "spec"} + ${ev.evidenceFile}`
		: `${ev.specFile ?? "spec"} (no evidence file)`;
	const badge = ev.passed ? style.success("✓") : style.error("✗");
	const c = ev.counts;
	const summaryParts = [
		`${c.pass} pass`,
		`${c.mismatch} mismatch`,
		`${c.stale} stale`,
		`${c.missing} missing`,
		...(c.skipped > 0 ? [`${c.skipped} skipped`] : []),
		...(c["setup-failed"] > 0 ? [`${c["setup-failed"]} setup-failed`] : []),
		...(c.error > 0 ? [`${c.error} error`] : []),
	];

	const lines = [
		`${badge} check — ${source}`,
		style.dim(`  ${summaryParts.join(" · ")}`),
		style.dim(`  spec revision:   ${ev.specRevision}`),
		style.dim(`  source revision: ${ev.sourceRevision}`),
	];

	for (const op of ev.operations) {
		const opTotal = op.cases.length;
		const opState =
			opTotal === 0
				? "no cases"
				: op.counts.pass === opTotal
					? `${op.counts.pass}/${opTotal} pass`
					: `${op.counts.pass}/${opTotal} pass (${opTotal - op.counts.pass} not passing)`;
		lines.push("");
		lines.push(`operation ${style.bold(op.operation)} — ${op.title} [${opState}]`);
		for (const item of op.cases) {
			lines.push(...formatCaseLines(item));
		}
	}

	if (ev.unmatchedObservations.length > 0) {
		lines.push("");
		lines.push(`unmatched observations (${ev.unmatchedObservations.length}):`);
		for (const obs of ev.unmatchedObservations) {
			lines.push(`  ${symbols.bullet} ${obs.rule} / ${obs.operation} / ${obs.case} [${obs.status}]`);
		}
	}

	return lines.join("\n");
}

function formatCaseLines(item: CaseEvaluation): string[] {
	const lines = [`  ${symbols.bullet} [${item.outcome}] ${item.ruleId} · ${item.caseName}`];
	if (item.source) lines.push(`    source: ${item.source}`);
	if (item.outcome === "mismatch") {
		lines.push(`    expected: ${boundedJson(item.expected)}`);
		lines.push(`    actual:   ${item.actual !== undefined ? boundedJson(item.actual) : "(none)"}`);
	} else if (item.outcome === "stale") {
		if (item.staleReasons?.includes("spec-revision")) {
			lines.push(`    spec revision:   current=${item.specRevision} observed=${item.observedSpecRevision ?? "(none)"}`);
		}
		if (item.staleReasons?.includes("source-revision")) {
			lines.push(
				`    source revision: current=${item.sourceRevision} observed=${item.observedSourceRevision ?? "(none)"}`,
			);
		}
	} else if (item.outcome !== "pass" && item.message) {
		lines.push(`    detail: ${item.message}`);
	}
	return lines;
}

function boundedJson(value: JsonValue, maxChars = 240): string {
	const raw = canonicalJson(value);
	return raw.length <= maxChars ? raw : `${raw.slice(0, maxChars - 1)}…`;
}

function formatInvalidResult(kind: "spec" | "bindings" | "evidence", diagnostics: SpecDiagnostic[]): string {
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
