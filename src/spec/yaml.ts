import {
	type Document,
	isAlias,
	isMap,
	isScalar,
	isSeq,
	LineCounter,
	type Node,
	parseAllDocuments,
	type Scalar,
} from "yaml";
import type { JsonValue, SourceLocation, SpecDiagnostic } from "./types";

const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const YAML11_BOOL_RE = /^(?:y|n|yes|no|on|off)$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?$/;
const UNDERSCORED_NUMBER_RE = /^[+-]?\d[\d_]*_(?:\d[\d_]*)(?:\.[\d_]+)?$/;
const RADIX_NUMBER_RE = /^0[bBoOxX][0-9a-fA-F_]+$/;
const SEXAGESIMAL_RE = /^[+-]?\d+(?::[0-5]?\d)+(?:\.\d+)?$/;

export interface SourceMap {
	/** Source location for a node's value (or the node itself) by RFC 6901 JSON Pointer. */
	values: Map<string, SourceLocation>;
	/** Source location for a mapping key by RFC 6901 JSON Pointer of the entry. */
	keys: Map<string, SourceLocation>;
}

export interface ParsedYamlResult {
	value: JsonValue | undefined;
	sourceMap: SourceMap;
	diagnostics: SpecDiagnostic[];
}

export function escapeJsonPointer(segment: string): string {
	return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

export function childPointer(parent: string, segment: string | number): string {
	const encoded = typeof segment === "number" ? String(segment) : escapeJsonPointer(segment);
	return `${parent}/${encoded}`;
}

/** Decimal value of a JSON number's text, as significant digits and exponent: equal for `1.0`, `1` and `10e-1`. */
function decimalValue(text: string): string {
	const sign = text.startsWith("-") ? "-" : "";
	const [mantissa = "", exponent = "0"] = text.slice(sign.length).toLowerCase().split("e");
	const [integer = "", fraction = ""] = mantissa.split(".");
	const digits = integer + fraction;
	let start = 0;
	while (digits[start] === "0") start++;
	if (start === digits.length) return "0";
	let end = digits.length;
	while (digits[end - 1] === "0") end--;
	return `${sign}${digits.slice(start, end)}e${Number(exponent) - fraction.length + digits.length - end}`;
}

export function parseJsonCompatibleYaml(source: string, file: string): ParsedYamlResult {
	const lineCounter = new LineCounter();
	const docs = parseAllDocuments(source, {
		lineCounter,
		schema: "core",
		uniqueKeys: true,
		merge: false,
		strict: true,
		logLevel: "silent",
	});

	const diagnostics: SpecDiagnostic[] = [];
	const sourceMap: SourceMap = { values: new Map(), keys: new Map() };

	const locFromOffset = (offset: number | undefined): SourceLocation | undefined => {
		if (offset === undefined || offset < 0) return undefined;
		const pos = lineCounter.linePos(offset);
		return { line: pos.line, col: pos.col };
	};

	const locFromNode = (node: Node | null | undefined): SourceLocation | undefined => {
		const range = node?.range;
		return range ? locFromOffset(range[0]) : undefined;
	};

	const pushError = (message: string, location?: SourceLocation, pointer?: string) => {
		diagnostics.push({ stage: "yaml", file, message, location, pointer });
	};

	if (docs.length === 0) {
		pushError("empty spec document; expected a YAML mapping", { line: 1, col: 1 }, "");
		return { value: undefined, sourceMap, diagnostics };
	}

	if (docs.length > 1) {
		const secondDoc = docs[1];
		const secondLoc = locFromOffset(secondDoc?.range?.[0]) ?? locFromNode(secondDoc?.contents);
		pushError("multi-document YAML streams are not supported; provide a single document", secondLoc, "");
	}

	const doc = docs[0] as Document.Parsed;

	// Reject non-1.2 YAML directives and custom %TAG directives.
	if (doc.directives.yaml.explicit && doc.directives.yaml.version !== "1.2") {
		pushError(
			`YAML directive version "${doc.directives.yaml.version}" is not supported; use YAML 1.2 (JSON-compatible subset)`,
			{ line: 1, col: 1 },
			"",
		);
	}
	for (const handle of Object.keys(doc.directives.tags)) {
		if (handle !== "!" && handle !== "!!") {
			pushError(
				`YAML %TAG directive "${handle}" is not allowed in the JSON-compatible subset`,
				{ line: 1, col: 1 },
				"",
			);
		}
	}

	// Collect parser-level errors, letting our AST walk emit detailed duplicate-key diagnostics with first-seen lines.
	let hasSyntaxError = false;
	for (const err of doc.errors) {
		if (err.code === "DUPLICATE_KEY") continue;
		hasSyntaxError = true;
		const firstLine = err.message.split("\n")[0] ?? err.message;
		pushError(firstLine, locFromOffset(err.pos[0]));
	}
	if (hasSyntaxError) {
		return { value: undefined, sourceMap, diagnostics };
	}

	if (!doc.contents) {
		if (diagnostics.length === 0) {
			pushError("empty spec document; expected a YAML mapping", { line: 1, col: 1 }, "");
		}
		return { value: undefined, sourceMap, diagnostics };
	}

	const checkPlainStringScalar = (scalar: Scalar, pointer: string, context: "key" | "value"): boolean => {
		const src = scalar.source ?? "";
		const loc = locFromNode(scalar);
		if (YAML11_BOOL_RE.test(src)) {
			pushError(
				`unquoted YAML 1.1 boolean "${src}" is not allowed in the JSON-compatible subset; use true/false or quote it as a string`,
				loc,
				pointer,
			);
			return false;
		}
		if (ISO_DATE_RE.test(src)) {
			pushError(
				`unquoted date/timestamp "${src}" is not allowed in the JSON-compatible subset; quote it as a string`,
				loc,
				pointer,
			);
			return false;
		}
		if (UNDERSCORED_NUMBER_RE.test(src) || RADIX_NUMBER_RE.test(src) || SEXAGESIMAL_RE.test(src)) {
			pushError(
				`non-JSON scalar "${src}" is not allowed in the JSON-compatible subset; use a base-10 JSON number or quote it as a string`,
				loc,
				pointer,
			);
			return false;
		}
		if (context === "key" && src === "<<") {
			pushError('YAML merge key "<<" is not allowed in the JSON-compatible subset', loc, pointer);
			return false;
		}
		return true;
	};

	const convertNode = (node: unknown, pointer: string): JsonValue | undefined => {
		if (node === null || node === undefined) {
			pushError(
				"implicit empty/null value is not allowed in the JSON-compatible subset; write null explicitly or provide a value",
				undefined,
				pointer,
			);
			return undefined;
		}

		if (isAlias(node)) {
			pushError(
				`YAML alias "*${node.source}" is not allowed in the JSON-compatible subset; write the value inline`,
				locFromNode(node),
				pointer,
			);
			return undefined;
		}

		const loc = locFromNode(node as Node);
		if (loc) sourceMap.values.set(pointer, loc);

		const maybeAnnotated = node as { anchor?: string; tag?: string };
		if (maybeAnnotated.anchor) {
			pushError(`YAML anchor "&${maybeAnnotated.anchor}" is not allowed in the JSON-compatible subset`, loc, pointer);
		}
		if (maybeAnnotated.tag) {
			pushError(`YAML tag "${maybeAnnotated.tag}" is not allowed in the JSON-compatible subset`, loc, pointer);
		}

		if (isMap(node)) {
			const result: { [key: string]: JsonValue } = {};
			const seenKeys = new Map<string, SourceLocation | undefined>();

			for (const pair of node.items) {
				const rawKey = pair.key;
				const keyLoc = locFromNode(rawKey as Node | null);

				if (rawKey === null || rawKey === undefined) {
					pushError("missing mapping key", loc, pointer);
					continue;
				}
				if (isAlias(rawKey)) {
					pushError(
						`YAML alias "*${rawKey.source}" is not allowed as a mapping key in the JSON-compatible subset`,
						keyLoc,
						pointer,
					);
					continue;
				}
				const keyAnnotated = rawKey as { anchor?: string; tag?: string };
				if (keyAnnotated.anchor) {
					pushError(
						`YAML anchor "&${keyAnnotated.anchor}" is not allowed in the JSON-compatible subset`,
						keyLoc,
						pointer,
					);
				}
				if (keyAnnotated.tag) {
					pushError(`YAML tag "${keyAnnotated.tag}" is not allowed in the JSON-compatible subset`, keyLoc, pointer);
				}
				if (!isScalar(rawKey)) {
					pushError("mapping keys must be strings; complex collection keys are not JSON-compatible", keyLoc, pointer);
					continue;
				}

				const isPlainKey = rawKey.type === "PLAIN" || rawKey.type === undefined;
				if (typeof rawKey.value !== "string") {
					const rawDisplay = rawKey.source ?? String(rawKey.value);
					pushError(
						`mapping key "${rawDisplay}" must be a string; quote non-string keys in the JSON-compatible subset`,
						keyLoc,
						pointer,
					);
					continue;
				}
				if (isPlainKey && rawKey.source === "") {
					pushError("implicit empty mapping key is not allowed; quote empty string keys explicitly", keyLoc, pointer);
					continue;
				}

				const keyStr = rawKey.value;
				const entryPtr = childPointer(pointer, keyStr);
				if (keyLoc) sourceMap.keys.set(entryPtr, keyLoc);

				if (isPlainKey) {
					checkPlainStringScalar(rawKey, entryPtr, "key");
				}

				if (seenKeys.has(keyStr)) {
					const firstLoc = seenKeys.get(keyStr);
					const firstSuffix = firstLoc ? ` (first defined at line ${firstLoc.line})` : "";
					pushError(`duplicate key "${keyStr}"${firstSuffix}`, keyLoc, entryPtr);
					// Still inspect value for other YAML subset issues, but do not overwrite the first key.
					if (pair.value !== null && pair.value !== undefined) {
						convertNode(pair.value, entryPtr);
					}
					continue;
				}
				seenKeys.set(keyStr, keyLoc);

				if (pair.value === null || pair.value === undefined) {
					pushError(
						`implicit empty value for key "${keyStr}" is not allowed in the JSON-compatible subset; write null explicitly or provide a value`,
						keyLoc,
						entryPtr,
					);
					continue;
				}

				const converted = convertNode(pair.value, entryPtr);
				if (converted !== undefined) {
					// Plain assignment would drop a "__proto__" key: it calls the prototype setter.
					Object.defineProperty(result, keyStr, {
						value: converted,
						enumerable: true,
						configurable: true,
						writable: true,
					});
				}
			}

			return result;
		}

		if (isSeq(node)) {
			const result: JsonValue[] = [];
			for (let i = 0; i < node.items.length; i++) {
				const item = node.items[i];
				const itemPtr = childPointer(pointer, i);
				if (item === null || item === undefined) {
					pushError(
						"implicit empty list item is not allowed in the JSON-compatible subset; write null explicitly or provide a value",
						loc,
						itemPtr,
					);
					continue;
				}
				const converted = convertNode(item, itemPtr);
				if (converted !== undefined) {
					result.push(converted);
				}
			}
			return result;
		}

		if (isScalar(node)) {
			const scalarType = node.type;
			const isQuotedOrBlock =
				scalarType === "QUOTE_DOUBLE" ||
				scalarType === "QUOTE_SINGLE" ||
				scalarType === "BLOCK_LITERAL" ||
				scalarType === "BLOCK_FOLDED";

			if (isQuotedOrBlock) {
				return typeof node.value === "string" ? node.value : String(node.value ?? "");
			}

			const src = node.source ?? "";
			if (src === "") {
				pushError(
					"implicit empty/null value is not allowed in the JSON-compatible subset; write null explicitly or provide a value",
					loc,
					pointer,
				);
				return undefined;
			}

			if (node.value === null) {
				if (src !== "null") {
					pushError(
						`implicit YAML null "${src}" is not allowed in the JSON-compatible subset; write lowercase null or quote it as a string`,
						loc,
						pointer,
					);
					return undefined;
				}
				return null;
			}

			if (typeof node.value === "boolean") {
				if (src !== "true" && src !== "false") {
					pushError(
						`YAML boolean "${src}" is not allowed in the JSON-compatible subset; use lowercase true/false or quote it as a string`,
						loc,
						pointer,
					);
					return undefined;
				}
				return node.value;
			}

			if (typeof node.value === "number") {
				if (!Number.isFinite(node.value) || !JSON_NUMBER_RE.test(src)) {
					pushError(
						`non-JSON number "${src}" is not allowed in the JSON-compatible subset; use a base-10 JSON number or quote it as a string`,
						loc,
						pointer,
					);
					return undefined;
				}
				if (decimalValue(src) !== decimalValue(String(node.value))) {
					pushError(
						`number "${src}" would be read as ${node.value}; quote it as a string to keep every digit`,
						loc,
						pointer,
					);
					return undefined;
				}
				return Object.is(node.value, -0) ? 0 : node.value;
			}

			if (typeof node.value === "string") {
				if (!checkPlainStringScalar(node, pointer, "value")) {
					return undefined;
				}
				return node.value;
			}

			pushError(`unsupported non-JSON scalar value "${src}"`, loc, pointer);
			return undefined;
		}

		pushError("unsupported YAML node", loc, pointer);
		return undefined;
	};

	const value = convertNode(doc.contents, "");
	return { value, sourceMap, diagnostics };
}
