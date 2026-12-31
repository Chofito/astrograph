import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, type CallToolResult, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import pkg from "../package.json";
import { findCheckoutRoot, findProjectRoot, NotIndexedError, Project } from "./core";
import { formatFooter } from "./format";
import { type Args, TOOLS, type Tool } from "./tools";

export const INSTRUCTIONS = [
	"Astrograph is a local code graph of this workspace (TypeScript, JavaScript, PHP). Use it for structure, call-flow, dependency and impact questions before grepping.",
	'Prefer astrograph_context for "how does X work". Before reading a file, call astrograph_outline on it (signatures and line ranges only), then read just the lines you need or use astrograph_node with includeCode. Use astrograph_search to find symbols, astrograph_callers / astrograph_callees for call flow, astrograph_trace for "how does X reach Y", astrograph_impact before editing and astrograph_affected for changed files.',
	"Use astrograph_docs for why something was decided or how it is meant to work: it searches the project's own Markdown and needs no index.",
	"Every tool fits its answer to maxTokens (sensible defaults) and states what it cut and how to get it (offset=, a narrower target, or a larger maxTokens). The footer shows each answer's approximate token cost.",
	"Code blocks are read from disk at call time and carry source line numbers: treat them as already read, and use the numbers to edit or to read neighbouring lines. The index re-syncs changed files before every call.",
	"References tagged [inferred] were matched by a unique method name without knowing the receiver type; double-check them when it matters.",
	"Use grep instead for literal text (messages, strings, comments, CSS classes, config keys); if astrograph_search or astrograph_context returns nothing relevant, switch to grep rather than rephrasing.",
	"If a tool reports that no .astrograph index exists, offer to run `astrograph init` in the project root.",
].join("\n\n");

/** Serves the tools over stdio. Projects are opened lazily and kept open. */
export async function serveMcp(cwd: string): Promise<void> {
	const server = new Server(
		{ name: "astrograph", version: pkg.version },
		{ capabilities: { tools: {} }, instructions: INSTRUCTIONS },
	);
	const projects = new Map<string, Project>();

	const projectFor = (path: string | undefined): Project => {
		const start = path ?? cwd;
		const root = findProjectRoot(start);
		if (!root) throw new NotIndexedError(start);
		const cached = projects.get(root);
		if (cached) return cached;
		const project = Project.open(root);
		projects.set(root, project);
		return project;
	};

	server.setRequestHandler(ListToolsRequestSchema, async () => ({
		tools: TOOLS.map((tool) => ({
			name: `astrograph_${tool.name}`,
			title: tool.title,
			description: tool.description,
			inputSchema: inputSchema(tool),
		})),
	}));

	server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
		const name = request.params.name.replace(/^astrograph_/, "");
		const tool = TOOLS.find((t) => t.name === name);
		if (!tool) return error(`Unknown tool: ${request.params.name}`);
		const raw = (request.params.arguments ?? {}) as Record<string, unknown>;
		try {
			const args = parseArgs(tool, raw);
			const path = typeof raw.projectPath === "string" ? raw.projectPath : undefined;
			if (tool.indexless) {
				const body = tool.run({ root: findCheckoutRoot(path ?? cwd) }, args);
				return { content: [{ type: "text", text: body + formatFooter(body) }] };
			}
			const project = projectFor(path);
			await project.ensureFresh(tool.alwaysSync ? 0 : undefined);
			const body = tool.run(project.graph, args);
			const text = body + formatFooter(body, project.graph.status());
			return { content: [{ type: "text", text }] };
		} catch (err) {
			if (err instanceof NotIndexedError) return error(err.message);
			return error(err instanceof Error ? err.message : String(err));
		}
	});

	const shutdown = () => {
		for (const project of projects.values()) project.close();
		void server.close().finally(() => process.exit(0));
	};
	process.once("SIGINT", shutdown);
	process.once("SIGTERM", shutdown);
	await server.connect(new StdioServerTransport());
}

function inputSchema(tool: Tool) {
	const properties: Record<string, unknown> = {};
	const required: string[] = [];
	for (const [key, param] of Object.entries(tool.params)) {
		properties[key] =
			param.type === "string[]"
				? { type: "array", items: { type: "string" }, description: param.description }
				: { type: param.type, description: param.description, ...(param.enum ? { enum: param.enum } : {}) };
		if (param.required) required.push(key);
	}
	properties.projectPath = {
		type: "string",
		description: "Optional project path; defaults to the server's working directory.",
	};
	return { type: "object" as const, properties, additionalProperties: false, ...(required.length ? { required } : {}) };
}

function parseArgs(tool: Tool, raw: Record<string, unknown>): Args {
	const args: Args = {};
	for (const [key, param] of Object.entries(tool.params)) {
		let value = raw[key];
		if (value === undefined || value === null || value === "") {
			if (param.required) throw new Error(`Missing required argument: ${key}`);
			continue;
		}
		if (param.type === "string[]") {
			const items = Array.isArray(value)
				? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
				: typeof value === "string"
					? value.split(/\s+/).filter(Boolean)
					: null;
			if (!items || (param.required && items.length === 0)) {
				throw new Error(`Argument ${key} must be a non-empty string[]`);
			}
			args[key] = items;
			continue;
		}
		if (param.type === "number" && typeof value === "string") value = Number(value);
		if (param.type === "boolean" && typeof value === "string") value = value === "true";
		if (typeof value !== param.type || (typeof value === "number" && !Number.isFinite(value))) {
			throw new Error(`Argument ${key} must be a ${param.type}`);
		}
		if (param.enum && !param.enum.includes(value as string)) {
			throw new Error(`Argument ${key} must be one of: ${param.enum.join(", ")}`);
		}
		args[key] = value as string | number | boolean;
	}
	return args;
}

function error(text: string): CallToolResult {
	return { content: [{ type: "text", text }], isError: true };
}
