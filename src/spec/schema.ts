import Ajv2020, { type ErrorObject } from "ajv/dist/2020";
import type { JsonValue, SpecDiagnostic } from "./types";
import { childPointer, type SourceMap } from "./yaml";

export const SPEC_SCHEMA_VERSION = 1 as const;
export const STABLE_ID_PATTERN = "^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$";

export const SPEC_SCHEMA = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	$id: "https://www.chofito.dev/astrograph/schemas/spec.v1.json",
	title: "Astrograph Rule Specification (v1, experimental)",
	type: "object",
	required: ["version", "operations", "rules"],
	additionalProperties: false,
	properties: {
		version: {
			type: "integer",
			const: SPEC_SCHEMA_VERSION,
		},
		operations: {
			type: "array",
			minItems: 1,
			items: { $ref: "#/$defs/operation" },
		},
		rules: {
			type: "array",
			minItems: 1,
			items: { $ref: "#/$defs/rule" },
		},
	},
	$defs: {
		stableId: {
			type: "string",
			pattern: STABLE_ID_PATTERN,
		},
		nonEmptyString: {
			type: "string",
			minLength: 1,
			pattern: "\\S",
		},
		jsonValue: {
			type: ["object", "array", "string", "number", "boolean", "null"],
		},
		operation: {
			type: "object",
			required: ["id", "title"],
			additionalProperties: false,
			properties: {
				id: { $ref: "#/$defs/stableId" },
				title: { $ref: "#/$defs/nonEmptyString" },
				description: { $ref: "#/$defs/nonEmptyString" },
			},
		},
		rule: {
			type: "object",
			required: ["id", "title", "rationale", "operations", "examples"],
			additionalProperties: false,
			properties: {
				id: { $ref: "#/$defs/stableId" },
				title: { $ref: "#/$defs/nonEmptyString" },
				rationale: { $ref: "#/$defs/nonEmptyString" },
				operations: {
					type: "array",
					minItems: 1,
					items: { $ref: "#/$defs/stableId" },
				},
				examples: {
					type: "array",
					minItems: 1,
					items: { $ref: "#/$defs/example" },
				},
			},
		},
		example: {
			type: "object",
			required: ["name", "input", "expected"],
			additionalProperties: false,
			properties: {
				name: { $ref: "#/$defs/nonEmptyString" },
				operation: { $ref: "#/$defs/stableId" },
				input: { $ref: "#/$defs/jsonValue" },
				expected: { $ref: "#/$defs/jsonValue" },
			},
		},
	},
} as const;

export const RUNTIME_RESULT_FIELDS = new Set([
	"verified",
	"status",
	"evidence",
	"observed",
	"actual",
	"result",
	"results",
	"passed",
	"failed",
	"skipped",
	"stale",
	"outcome",
	"outcomes",
	"execution",
	"runat",
	"lastrun",
	"revision",
	"commit",
	"checked",
]);

export const EXPRESSION_OR_COMMAND_FIELDS = new Set([
	"expr",
	"expression",
	"expressions",
	"cel",
	"condition",
	"conditions",
	"predicate",
	"predicates",
	"formula",
	"when",
	"guard",
	"assert",
	"assertion",
	"assertions",
	"script",
	"command",
	"commands",
	"cmd",
	"exec",
	"eval",
	"run",
]);

const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
const compiledValidate = ajv.compile(SPEC_SCHEMA);

export function validateSpecSchema(value: JsonValue | undefined, sourceMap: SourceMap, file: string): SpecDiagnostic[] {
	if (compiledValidate(value)) return [];
	const errors = compiledValidate.errors ?? [];

	const typeErrorPaths = new Set(errors.filter((e) => e.keyword === "type").map((e) => e.instancePath));
	const diagnostics: SpecDiagnostic[] = [];

	for (const err of errors) {
		// Avoid emitting both "must be integer" and "must be equal to constant" on the same node.
		if (err.keyword === "const" && typeErrorPaths.has(err.instancePath)) continue;
		diagnostics.push(formatAjvError(err, sourceMap, file));
	}

	return diagnostics;
}

function formatAjvError(err: ErrorObject, sourceMap: SourceMap, file: string): SpecDiagnostic {
	const basePointer = err.instancePath;

	if (err.keyword === "additionalProperties") {
		const prop = String((err.params as { additionalProperty?: string }).additionalProperty ?? "");
		const propPointer = childPointer(basePointer, prop);
		const location =
			sourceMap.keys.get(propPointer) ?? sourceMap.values.get(propPointer) ?? sourceMap.values.get(basePointer);
		const normalized = prop.toLowerCase();

		let message: string;
		if (RUNTIME_RESULT_FIELDS.has(normalized)) {
			message = `authored spec cannot contain runtime/verification field "${prop}"; rules cannot be declared verified`;
		} else if (EXPRESSION_OR_COMMAND_FIELDS.has(normalized)) {
			message = `unsupported expression/command field "${prop}" is not allowed; express rules with concrete input/expected examples`;
		} else {
			message = `unknown property "${prop}" is not allowed in spec v${SPEC_SCHEMA_VERSION}`;
		}

		return { stage: "schema", file, location, pointer: propPointer, message };
	}

	const location = sourceMap.values.get(basePointer) ?? sourceMap.keys.get(basePointer);

	if (err.keyword === "const" && basePointer === "/version") {
		return {
			stage: "schema",
			file,
			location,
			pointer: basePointer,
			message: `unsupported spec version; expected ${SPEC_SCHEMA_VERSION}`,
		};
	}

	if (err.keyword === "required") {
		const missing = String((err.params as { missingProperty?: string }).missingProperty ?? "");
		return {
			stage: "schema",
			file,
			location,
			pointer: basePointer,
			message: `missing required property "${missing}"`,
		};
	}

	if (err.keyword === "pattern") {
		if (err.schemaPath.includes("/stableId/")) {
			return {
				stage: "schema",
				file,
				location,
				pointer: basePointer,
				message:
					'invalid identifier; use lowercase segments separated by ".", "-", or "_" (for example "rooms.turnover")',
			};
		}
		if (err.schemaPath.includes("/nonEmptyString/")) {
			return {
				stage: "schema",
				file,
				location,
				pointer: basePointer,
				message: "must contain at least one non-whitespace character",
			};
		}
	}

	if (err.keyword === "type") {
		return {
			stage: "schema",
			file,
			location,
			pointer: basePointer,
			message: `invalid type: ${err.message ?? "unexpected type"}`,
		};
	}

	if (err.keyword === "minItems") {
		const limit = (err.params as { limit?: number }).limit ?? 1;
		return {
			stage: "schema",
			file,
			location,
			pointer: basePointer,
			message: `must contain at least ${limit} item(s)`,
		};
	}

	if (err.keyword === "minLength") {
		return {
			stage: "schema",
			file,
			location,
			pointer: basePointer,
			message: "must not be empty",
		};
	}

	return {
		stage: "schema",
		file,
		location,
		pointer: basePointer,
		message: err.message ?? "schema validation failed",
	};
}
