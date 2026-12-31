import type { Node, Tree } from "web-tree-sitter";
import {
	type ExtractedRef,
	type ExtractedSymbol,
	type Extraction,
	type RefKind,
	type SymbolKind,
	signatureOf,
	type TestFallbackKind,
} from "./types";

interface Scope {
	/** Symbol that owns refs found here (null = file level). */
	owner: number | null;
	/** Enclosing class symbol, used to qualify members. */
	cls: number | null;
	/** Enclosing static `bun:test` suite symbol, used to qualify nested suites, tests and hooks. */
	suite: number | null;
	/** Only file-level declarations become symbols; nested ones fold into their owner. */
	topLevel: boolean;
	/** True at file level and inside suite callbacks, where test/suite/hook calls are recognized. */
	allowTests: boolean;
	/** True inside a dynamically named `bun:test` suite; nested tests fall back instead of getting static IDs. */
	inDynamicSuite: boolean;
	/** Known receiver types: `x` from `const x = new Foo()` or `x: Foo`, `this.db` from fields. */
	types: Map<string, string>;
}

/**
 * Names bound inside a function or block, plus destructured file-level names (which are not symbols).
 * The value is `f` for `x = f()`, `"pkg"` (quoted) for `x = require("pkg")`, else null.
 */
interface Bindings {
	parent: Bindings | null;
	isFunction: boolean;
	/** Created on the first name: most blocks bind nothing. */
	names?: Map<string, string | null>;
}

type TestApi = "describe" | "test" | "it" | "beforeAll" | "beforeEach" | "afterAll" | "afterEach";

interface TestImports {
	bunBindings: Map<string, TestApi>;
	bunNamespaces: Set<string>;
	externalBindings: Map<string, { api: TestApi; runner: string }>;
	externalNamespaces: Map<string, string>;
	localNames: Set<string>;
}

interface MatchedTestCall {
	api: TestApi;
	kind: TestFallbackKind;
	runner: string;
	isBunTest: boolean;
	dynamic: boolean;
	todo: boolean;
	calleeLabel: string;
	curriedArgs: Node | null;
}

const TEST_APIS = new Set<TestApi>(["describe", "test", "it", "beforeAll", "beforeEach", "afterAll", "afterEach"]);
const HOOK_APIS = new Set<TestApi>(["beforeAll", "beforeEach", "afterAll", "afterEach"]);
const SUITE_MODIFIERS = new Set(["only", "skip", "todo", "concurrent", "serial", "if", "skipIf", "each"]);
const TEST_MODIFIERS = new Set(["only", "skip", "todo", "failing", "concurrent", "serial", "if", "skipIf", "each"]);
const CURRIED_MODIFIERS = new Set(["if", "skipIf", "each"]);
const TEST_SYMBOL_KINDS = new Set<SymbolKind>(["suite", "test", "hook"]);

const FUNCTION_VALUES = new Set(["arrow_function", "function_expression", "function", "generator_function"]);
const FUNCTION_SCOPES = new Set([
	...FUNCTION_VALUES,
	"function_declaration",
	"generator_function_declaration",
	"method_definition",
	// Signatures only bind their own parameters: `(document: string) => void` hides nothing outside.
	"function_signature",
	"method_signature",
	"abstract_method_signature",
	"call_signature",
	"construct_signature",
	"function_type",
	"constructor_type",
]);
/**
 * Nodes whose identifier and pattern children are names they bind: JS parameters, `x => …`,
 * `function x() {}` as a value, `catch (x)`. An arrow's body can match too: at worst, a default value
 * that uses the same name is left `unresolved`.
 */
const BINDING_PARENTS = new Set(["formal_parameters", "arrow_function", "function_expression", "catch_clause"]);
const BLOCK_SCOPES = new Set(["statement_block", "for_statement", "for_in_statement", "catch_clause", "switch_body"]);
const MAX_DEPTH = 1500;

/** Extracts declarations, calls, JSX renders, inheritance, module bindings and Bun tests from a JS/TS tree. */
export function extractTypeScript(tree: Tree): Extraction {
	const out: Extraction = { symbols: [], refs: [], imports: [], testFallbacks: [] };
	const root = tree.rootNode;
	const testImports = scanTestImports(root);
	const fileBindings: Bindings = { parent: null, isFunction: true };
	let bindings = fileBindings;
	/** Roots are settled once the walk ends: a binding may come after its use (`var`, nested functions). */
	const roots: { ref: ExtractedRef; bindings: Bindings }[] = [];

	const addSymbol = (
		node: Node,
		name: string,
		kind: SymbolKind,
		scope: Scope,
		exported: boolean,
		declNode: Node = node,
	): number => {
		const parent = scope.cls;
		const parentName = parent !== null ? out.symbols[parent]?.qualifiedName : undefined;
		const symbol: ExtractedSymbol = {
			name,
			qualifiedName: parentName ? `${parentName}.${name}` : name,
			kind,
			parent,
			exported,
			startLine: declNode.startPosition.row + 1,
			endLine: declNode.endPosition.row + 1,
			signature: signatureOf(declNode, bodyOf(node)),
			returnType: returnTypeOf(node),
		};
		out.symbols.push(symbol);
		return out.symbols.length - 1;
	};

	const addRef = (kind: RefKind, target: Node | null, scope: Scope, line: number) => {
		if (!target) return;
		const { name, receiver, root } = splitTarget(target);
		if (!name) return;
		const type = receiver ? scope.types.get(receiver) : undefined;
		const ref: ExtractedRef = { kind, from: scope.owner, name, receiver, root, hints: type ? [type] : null, line };
		// `this.x = f()`: the field's value comes from f.
		if (receiver?.startsWith("this.") && type?.startsWith("()")) ref.root = type.slice(2);
		if (ref.root) roots.push({ ref, bindings });
		out.refs.push(ref);
	};

	/**
	 * Type and value uses are only kept for names bound in the file (imports and
	 * top-level declarations), which are known once the walk ends.
	 */
	const uses: { kind: "type" | "use"; node: Node; owner: number | null }[] = [];

	// `node.type` crosses into WASM on every read, so the walk reads it once per node and passes it on.
	const visitChildren = (node: Node, scope: Scope, depth: number, type = node.type) => {
		const outer = bindings;
		bindings = openBindings(node, type, outer);
		for (let i = 0; i < node.namedChildCount; i++) {
			const child = node.namedChild(i);
			if (child) visit(child, scope, depth + 1, type);
		}
		bindings = outer;
	};

	const childScope = (
		owner: number | null,
		opts: Partial<Pick<Scope, "cls" | "suite" | "topLevel" | "allowTests" | "inDynamicSuite" | "types">> = {},
	): Scope => ({
		owner,
		cls: opts.cls ?? null,
		suite: opts.suite ?? null,
		topLevel: opts.topLevel ?? false,
		allowTests: opts.allowTests ?? false,
		inDynamicSuite: opts.inDynamicSuite ?? false,
		types: opts.types ?? new Map(),
	});

	const addTestSymbol = (
		node: Node,
		name: string,
		kind: TestFallbackKind,
		suite: number | null,
		signature: string,
	): number => {
		const suiteName = suite !== null ? out.symbols[suite]?.qualifiedName : undefined;
		const symbol: ExtractedSymbol = {
			name,
			qualifiedName: suiteName ? `${suiteName} > ${name}` : name,
			kind,
			parent: suite,
			exported: false,
			startLine: node.startPosition.row + 1,
			endLine: node.endPosition.row + 1,
			signature,
		};
		out.symbols.push(symbol);
		return out.symbols.length - 1;
	};

	const visitClass = (node: Node, name: string, scope: Scope, exported: boolean, declNode: Node = node) => {
		const index = addSymbol(node, name, "class", scope, exported, declNode);
		const body = node.childForFieldName("body");
		const inner = childScope(index, { cls: index, types: body ? fieldTypes(body) : new Map() });
		for (let i = 0; i < node.namedChildCount; i++) {
			const child = node.namedChild(i);
			if (child?.type === "class_heritage") visitHeritage(child, inner);
		}
		if (body) visitClassBody(body, inner);
	};

	/** `constructor(private db: Database)` declares a `db` property. */
	const addParameterProperties = (ctor: Node, scope: Scope) => {
		const params = ctor.childForFieldName("parameters");
		for (let i = 0; i < (params?.namedChildCount ?? 0); i++) {
			const param = params?.namedChild(i);
			const pattern = param?.childForFieldName("pattern");
			if (param && pattern?.type === "identifier" && hasModifier(param)) {
				addSymbol(param, pattern.text, "property", scope, false);
			}
		}
	};

	const visitHeritage = (node: Node, scope: Scope) => {
		const line = node.startPosition.row + 1;
		for (let i = 0; i < node.namedChildCount; i++) {
			const child = node.namedChild(i);
			if (!child) continue;
			if (child.type === "extends_clause") {
				addRef("extends", child.childForFieldName("value"), scope, line);
			} else if (child.type === "implements_clause") {
				for (let j = 0; j < child.namedChildCount; j++) {
					addRef("implements", child.namedChild(j), scope, line);
				}
			} else {
				// JS grammar: `class A extends B` has the expression directly under class_heritage.
				addRef("extends", child, scope, line);
			}
		}
	};

	const visitClassBody = (body: Node, scope: Scope) => {
		for (let i = 0; i < body.namedChildCount; i++) {
			const member = body.namedChild(i);
			if (!member) continue;
			const nameNode = member.childForFieldName("name");
			const name = nameNode ? memberName(nameNode) : undefined;
			switch (member.type) {
				case "method_definition":
				case "method_signature":
				case "abstract_method_signature": {
					if (!name) break;
					const index = addSymbol(member, name, "method", scope, false);
					if (name === "constructor") addParameterProperties(member, scope);
					visitChildren(member, { ...scope, owner: index, types: new Map(scope.types) }, 0);
					break;
				}
				case "public_field_definition":
				case "field_definition": {
					const fieldName = name ?? memberName(member.childForFieldName("property"));
					if (!fieldName) break;
					const value = member.childForFieldName("value");
					const kind = value && FUNCTION_VALUES.has(value.type) ? "method" : "property";
					const index = addSymbol(member, fieldName, kind, scope, false);
					const type = member.childForFieldName("type");
					if (type) visit(type, { ...scope, owner: index }, 0);
					if (value) visit(value, { ...scope, owner: index, types: new Map(scope.types) }, 0);
					break;
				}
				default:
					visit(member, scope, 0);
			}
		}
	};

	const visitDeclaration = (node: Node, scope: Scope, exported: boolean, declNode: Node): string | undefined => {
		const name = node.childForFieldName("name")?.text;
		switch (node.type) {
			case "function_declaration":
			case "generator_function_declaration":
			case "function_signature": {
				if (!name) return;
				const index = addSymbol(node, name, "function", scope, exported, declNode);
				visitChildren(node, childScope(index), 0);
				return name;
			}
			case "class_declaration":
			case "abstract_class_declaration":
				if (!name) return;
				visitClass(node, name, scope, exported, declNode);
				return name;
			case "interface_declaration": {
				if (!name) return;
				const index = addSymbol(node, name, "interface", scope, exported, declNode);
				const inner = childScope(index, { cls: index });
				for (let i = 0; i < node.namedChildCount; i++) {
					const child = node.namedChild(i);
					if (child?.type !== "extends_type_clause") continue;
					for (let j = 0; j < child.namedChildCount; j++) {
						addRef("extends", child.namedChild(j), inner, child.startPosition.row + 1);
					}
				}
				// Members, so calls through an interface-typed receiver have a target.
				const body = node.childForFieldName("body");
				for (let i = 0; i < (body?.namedChildCount ?? 0); i++) {
					const member = body?.namedChild(i);
					const memberName = member ? memberNameOf(member) : undefined;
					if (!member || !memberName) continue;
					const kind = member.type === "method_signature" ? "method" : "property";
					if (kind === "property" && member.type !== "property_signature") continue;
					const index = addSymbol(member, memberName, kind, inner, false);
					visitChildren(member, { ...inner, owner: index }, 0);
				}
				return name;
			}
			case "type_alias_declaration": {
				if (!name) return;
				const index = addSymbol(node, name, "type", scope, exported, declNode);
				visitChildren(node, childScope(index), 0);
				return name;
			}
			case "enum_declaration":
				if (!name) return;
				addSymbol(node, name, "enum", scope, exported, declNode);
				return name;
			case "lexical_declaration":
			case "variable_declaration":
				visitVariables(node, scope, exported, declNode);
				return;
			default:
				visit(node, scope, 0);
				return;
		}
	};

	const visitVariables = (node: Node, scope: Scope, exported: boolean, declNode: Node) => {
		const isConst = node.child(0)?.type === "const";
		for (let i = 0; i < node.namedChildCount; i++) {
			const declarator = node.namedChild(i);
			if (declarator?.type !== "variable_declarator") continue;
			const nameNode = declarator.childForFieldName("name");
			const value = declarator.childForFieldName("value");
			if (!nameNode) continue;

			const required = value ? requireSource(value) : undefined;
			if (required !== undefined) {
				addRequire(nameNode, required);
				continue;
			}
			if (nameNode.type !== "identifier") {
				bindPattern(nameNode, node.type === "variable_declaration" ? functionBindings(bindings) : bindings);
				if (value) visit(value, scope, 0);
				continue;
			}
			const name = nameNode.text;
			if (value && (value.type === "class" || value.type === "class_expression")) {
				visitClass(value, name, scope, exported, node.namedChildCount === 1 ? declNode : declarator);
				continue;
			}
			const kind: SymbolKind =
				value && FUNCTION_VALUES.has(value.type) ? "function" : isConst ? "constant" : "variable";
			const index = addSymbol(
				declarator,
				name,
				kind,
				scope,
				exported,
				node.namedChildCount === 1 ? declNode : declarator,
			);
			if (value) visit(value, childScope(index), 0);
		}
	};

	const addRequire = (nameNode: Node, source: string) => {
		if (nameNode.type === "identifier") {
			out.imports.push({ local: nameNode.text, imported: "*", source, reexport: false });
			return;
		}
		if (nameNode.type !== "object_pattern") return;
		for (let i = 0; i < nameNode.namedChildCount; i++) {
			const prop = nameNode.namedChild(i);
			if (!prop) continue;
			if (prop.type === "shorthand_property_identifier_pattern") {
				out.imports.push({ local: prop.text, imported: prop.text, source, reexport: false });
			} else if (prop.type === "pair_pattern") {
				const key = prop.childForFieldName("key")?.text;
				const value = prop.childForFieldName("value");
				if (key && value?.type === "identifier") {
					out.imports.push({ local: value.text, imported: key, source, reexport: false });
				}
			}
		}
	};

	const visitImport = (node: Node) => {
		const source = stringValue(node.childForFieldName("source"));
		if (source === undefined) return;
		for (let i = 0; i < node.namedChildCount; i++) {
			const clause = node.namedChild(i);
			if (clause?.type !== "import_clause") continue;
			for (let j = 0; j < clause.namedChildCount; j++) {
				const part = clause.namedChild(j);
				if (!part) continue;
				if (part.type === "identifier") {
					out.imports.push({ local: part.text, imported: "default", source, reexport: false });
				} else if (part.type === "namespace_import") {
					const local = part.namedChild(0)?.text;
					if (local) out.imports.push({ local, imported: "*", source, reexport: false });
				} else if (part.type === "named_imports") {
					for (const [imported, local] of specifiers(part)) {
						out.imports.push({ local, imported, source, reexport: false });
					}
				}
			}
		}
	};

	const visitExport = (node: Node, scope: Scope) => {
		const source = stringValue(node.childForFieldName("source")) ?? null;
		const isDefault = hasToken(node, "default");
		const declaration = node.childForFieldName("declaration");
		if (declaration) {
			const name = visitDeclaration(declaration, scope, true, node);
			if (isDefault && name) {
				out.imports.push({ local: "default", imported: name, source: null, reexport: true });
			}
			return;
		}

		let sawClause = false;
		for (let i = 0; i < node.namedChildCount; i++) {
			const child = node.namedChild(i);
			if (!child) continue;
			if (child.type === "export_clause") {
				sawClause = true;
				for (const [imported, local] of specifiers(child)) {
					out.imports.push({ local, imported, source, reexport: true });
				}
			} else if (child.type === "namespace_export") {
				sawClause = true;
				const local = child.namedChild(0)?.text;
				if (local && source) {
					out.imports.push({ local, imported: "*", source, reexport: true });
				}
			}
		}
		if (source && !sawClause) {
			out.imports.push({ local: "*", imported: "*", source, reexport: true });
			return;
		}

		const value = node.childForFieldName("value");
		if (!isDefault || !value) return;
		if (value.type === "identifier") {
			out.imports.push({ local: "default", imported: value.text, source: null, reexport: true });
		} else if (value.type === "class" || value.type === "class_expression") {
			visitClass(value, "default", scope, true, node);
		} else if (FUNCTION_VALUES.has(value.type)) {
			const index = addSymbol(value, "default", "function", scope, true, node);
			visitChildren(value, childScope(index), 0);
		} else {
			visit(value, scope, 0);
		}
	};

	const visitTestCall = (node: Node, match: MatchedTestCall, scope: Scope, depth: number): boolean => {
		const args = node.childForFieldName("arguments");
		if (!args) return false;
		const startLine = node.startPosition.row + 1;
		const endLine = node.endPosition.row + 1;

		if (!match.isBunTest) {
			if (!looksLikeTestCall(match, args)) return false;
			out.testFallbacks.push({
				kind: match.kind,
				reason: "unsupported-runner",
				runner: match.runner,
				suite: null,
				startLine,
				endLine,
			});
			const argScope = childScope(null, { allowTests: false, types: new Map(scope.types) });
			if (match.curriedArgs) visitChildren(match.curriedArgs, argScope, depth + 1);
			for (let i = 0; i < args.namedChildCount; i++) {
				const arg = args.namedChild(i);
				if (!arg) continue;
				if (match.kind === "suite" && FUNCTION_VALUES.has(arg.type)) {
					visitChildren(arg, childScope(null, { allowTests: true, types: new Map(scope.types) }), depth + 1);
				} else {
					visit(arg, argScope, depth + 1);
				}
			}
			return true;
		}

		// bun:test hook: beforeAll / beforeEach / afterAll / afterEach
		if (match.kind === "hook") {
			if (args.namedChildCount === 0) return false;
			if (scope.inDynamicSuite) {
				visitChildren(
					args,
					childScope(scope.owner, { suite: scope.suite, inDynamicSuite: true, types: new Map(scope.types) }),
					depth + 1,
				);
				return true;
			}
			const index = addTestSymbol(node, match.api, "hook", scope.suite, `${match.api}()`);
			visitChildren(args, childScope(index, { suite: scope.suite, types: new Map(scope.types) }), depth + 1);
			return true;
		}

		// bun:test suite (describe) or test case (test / it)
		if (args.namedChildCount === 0) return false;
		const nameArg = args.namedChild(0);
		const staticName = !match.dynamic ? staticStringValue(nameArg) : undefined;
		const curriedScope = childScope(scope.owner, {
			suite: scope.suite,
			inDynamicSuite: scope.inDynamicSuite,
			types: new Map(scope.types),
		});

		if (scope.inDynamicSuite || staticName === undefined) {
			if (!scope.inDynamicSuite) {
				out.testFallbacks.push({
					kind: match.kind,
					reason: "dynamic-name",
					runner: "bun:test",
					suite: scope.suite,
					startLine,
					endLine,
				});
			}
			if (match.curriedArgs) visitChildren(match.curriedArgs, curriedScope, depth + 1);
			for (let i = 0; i < args.namedChildCount; i++) {
				const arg = args.namedChild(i);
				if (!arg) continue;
				if (match.kind === "suite" && FUNCTION_VALUES.has(arg.type)) {
					visitChildren(
						arg,
						childScope(scope.suite, {
							suite: scope.suite,
							allowTests: true,
							inDynamicSuite: true,
							types: new Map(scope.types),
						}),
						depth + 1,
					);
				} else {
					visit(
						arg,
						childScope(scope.suite, {
							suite: scope.suite,
							inDynamicSuite: scope.inDynamicSuite || match.kind === "suite",
							types: new Map(scope.types),
						}),
						depth + 1,
					);
				}
			}
			return true;
		}

		// Statically named bun:test suite or test case
		const index = addTestSymbol(
			node,
			staticName,
			match.kind,
			scope.suite,
			formatTestSignature(match.calleeLabel, staticName),
		);
		if (match.curriedArgs) visitChildren(match.curriedArgs, curriedScope, depth + 1);
		for (let i = 1; i < args.namedChildCount; i++) {
			const arg = args.namedChild(i);
			if (!arg) continue;
			if (match.kind === "suite" && FUNCTION_VALUES.has(arg.type)) {
				visitChildren(
					arg,
					childScope(index, { suite: index, allowTests: true, types: new Map(scope.types) }),
					depth + 1,
				);
			} else {
				visit(
					arg,
					childScope(index, { suite: match.kind === "suite" ? index : scope.suite, types: new Map(scope.types) }),
					depth + 1,
				);
			}
		}
		return true;
	};

	const visit = (node: Node, scope: Scope, depth: number, parentType = ""): void => {
		if (depth > MAX_DEPTH) return;
		const nodeType = node.type;
		switch (nodeType) {
			case "import_statement":
				if (scope.topLevel) visitImport(node);
				return;
			case "export_statement":
				if (scope.topLevel) {
					visitExport(node, scope);
					return;
				}
				break;
			case "call_expression": {
				if (scope.allowTests) {
					const matched = matchTestCall(node, testImports);
					if (matched && visitTestCall(node, matched, scope, depth)) return;
				}
				const fn = node.childForFieldName("function");
				if (fn?.type === "identifier" && fn.text === "require") return;
				if (fn && fn.type !== "import" && fn.type !== "super") addRef("call", fn, scope, lineOf(node));
				break;
			}
			case "new_expression":
				addRef("new", node.childForFieldName("constructor"), scope, lineOf(node));
				break;
			case "variable_declarator":
			case "required_parameter":
			case "optional_parameter": {
				const binding = node.childForFieldName("name") ?? node.childForFieldName("pattern");
				const type = declaredType(node);
				if (binding?.type === "identifier" && type) scope.types.set(binding.text, type);
				if (binding && nodeType === "variable_declarator") {
					const target = parentType === "variable_declaration" ? functionBindings(bindings) : bindings;
					const required = type === "()require" ? requiredPackage(node.childForFieldName("value")) : undefined;
					bindPattern(
						binding,
						target,
						required ?? (binding.type === "identifier" && type?.startsWith("()") ? type.slice(2) : null),
					);
				} else if (binding) {
					bindPattern(binding, bindings);
				}
				break;
			}
			case "type_identifier":
			case "nested_type_identifier":
				uses.push({ kind: "type", node, owner: scope.owner });
				return;
			case "identifier":
			case "shorthand_property_identifier":
				if (BINDING_PARENTS.has(parentType)) bindPattern(node, bindings);
				uses.push({ kind: "use", node, owner: scope.owner });
				return;
			case "jsx_opening_element":
			case "jsx_self_closing_element": {
				const name = node.childForFieldName("name");
				if (name && /^[A-Z]/.test(name.text)) addRef("render", name, scope, lineOf(node));
				break;
			}
			default:
				// Nested declarations are not symbols: their refs fold into the owner.
				if (scope.topLevel && isDeclaration(nodeType)) {
					visitDeclaration(node, scope, false, node);
					return;
				}
				if (BINDING_PARENTS.has(parentType)) bindPattern(node, bindings);
				if (VALUE_DECLARATIONS.has(nodeType)) {
					const name = node.childForFieldName("name");
					if (name) bind(bindings, name.text);
				}
				// Callbacks at file level or suite level are not file scope.
				if ((scope.topLevel || scope.allowTests) && FUNCTION_VALUES.has(nodeType)) {
					visitChildren(node, { ...scope, topLevel: false, allowTests: false }, depth, nodeType);
					return;
				}
		}
		visitChildren(node, scope, depth, nodeType);
	};

	visitChildren(root, childScope(null, { topLevel: true, allowTests: true }), 0);
	for (const { ref, bindings } of roots) ref.root = freeRoot(ref, bindings);
	for (const s of out.symbols) {
		// `const { fetch } = deps; const x = fetch()`: that `fetch` is neither an import nor the global.
		if (s.returnType?.startsWith("()") && fileBindings.names?.has(s.returnType.slice(2))) s.returnType = undefined;
	}
	addUses(out, uses);
	return out;
}

/** The bindings in force for a node's children: a new level for functions and blocks. Parameters are bound as the walk meets them. */
function openBindings(node: Node, type: string, outer: Bindings): Bindings {
	const isFunction = FUNCTION_SCOPES.has(type);
	if (!isFunction && !BLOCK_SCOPES.has(type)) return outer;
	const inner: Bindings = { parent: outer, isFunction };
	if (type === "for_in_statement") {
		const kind = node.childForFieldName("kind")?.text;
		const left = node.childForFieldName("left");
		if (kind && left) bindPattern(left, kind === "var" ? functionBindings(outer) : inner);
	}
	return inner;
}

function bind(bindings: Bindings, name: string, value: string | null = null) {
	bindings.names ??= new Map();
	bindings.names.set(name, value);
}

/** Where `var` lands. */
function functionBindings(bindings: Bindings): Bindings {
	let current = bindings;
	while (!current.isFunction && current.parent) current = current.parent;
	return current;
}

/** Binds every name a pattern declares: `x`, `{ a, b: c = 1, ...rest }`, `[a, b]`. */
function bindPattern(pattern: Node, bindings: Bindings, value: string | null = null) {
	switch (pattern.type) {
		case "identifier":
		case "shorthand_property_identifier_pattern":
			bind(bindings, pattern.text, value);
			return;
		case "pair_pattern": {
			const target = pattern.childForFieldName("value");
			if (target) bindPattern(target, bindings, value);
			return;
		}
		case "assignment_pattern":
		case "object_assignment_pattern": {
			const target = pattern.childForFieldName("left");
			if (target) bindPattern(target, bindings, value);
			return;
		}
		case "object_pattern":
		case "array_pattern":
		case "rest_pattern":
			for (let i = 0; i < pattern.namedChildCount; i++) {
				const child = pattern.namedChild(i);
				if (child) bindPattern(child, bindings, value);
			}
	}
}

/** `"pkg"`, quotes included, for `require("pkg")`; undefined for paths, bundler aliases (`@/x`, `~/x`, `#x`) and expressions. */
function requiredPackage(value: Node | null): string | undefined {
	const source = value ? requireSource(value) : undefined;
	return source !== undefined && /^(@[\w.-]+\/)?\w/.test(source) ? `"${source}"` : undefined;
}

function isBound(name: string, from: Bindings): boolean {
	for (let scope: Bindings | null = from; scope; scope = scope.parent) if (scope.names?.has(name)) return true;
	return false;
}

/**
 * The file-level name or global a reference starts from, or null when a parameter or local hides it.
 * A call on a local `x = f()` starts from `f`; names from a local `require("pkg")` start from `"pkg"`.
 */
function freeRoot(ref: ExtractedRef, from: Bindings): string | null {
	let root = ref.root ?? null;
	let followed = false;
	for (let scope: Bindings | null = from; root && scope; ) {
		const value: string | null | undefined = scope.names?.get(root);
		if (value === undefined) {
			scope = scope.parent;
			continue;
		}
		if (value?.startsWith('"')) return isBound("require", scope) ? null : value;
		if (followed || value === null || value === root || ref.receiver !== root) return null;
		root = value;
		followed = true;
	}
	return root;
}

/**
 * Keeps the type and value uses whose name is bound in the file, skipping the
 * identifiers that name a declaration or are already a call, `new` or JSX ref.
 * Namespace imports (`ns`) are only kept as the qualifier of a type (`ns.T`).
 */
function addUses(out: Extraction, uses: { kind: "type" | "use"; node: Node; owner: number | null }[]) {
	if (uses.length === 0) return;
	const bound = new Set<string>();
	const namespaces = new Set<string>();
	for (const s of out.symbols) if (s.parent === null && !TEST_SYMBOL_KINDS.has(s.kind)) bound.add(s.name);
	for (const i of out.imports) {
		if (i.reexport) continue;
		if (i.imported === "*") namespaces.add(i.local);
		else bound.add(i.local);
	}
	const seen = new Set<string>();
	for (const { kind, node, owner } of uses) {
		const { name, receiver, root } = splitTarget(node);
		if (!name) continue;
		if (receiver === null ? !bound.has(name) : !namespaces.has(receiver)) continue;
		if (isNameOrCallee(node)) continue;
		const line = lineOf(node);
		const key = `${kind} ${owner} ${receiver} ${name} ${line}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.refs.push({ kind, from: owner, name, receiver, root, hints: null, line });
	}
}

/**
 * Fields under which an identifier declares a name (`name`, `pattern`, `parameter`), is written
 * (`left`), or is the target of a call / `new` ref recorded elsewhere.
 */
const NOT_A_USE = ["name", "pattern", "parameter", "left", "function", "constructor"];

function isNameOrCallee(node: Node): boolean {
	const parent = node.parent;
	return !!parent && NOT_A_USE.some((field) => parent.childForFieldName(field)?.id === node.id);
}

/** The node whose start ends a symbol's signature: a body block, or an arrow/function value's body. */
function bodyOf(node: Node): Node | null {
	const body = node.childForFieldName("body");
	if (body) return body;
	const value = node.childForFieldName("value");
	return value && FUNCTION_VALUES.has(value.type)
		? value.childForFieldName("body")
		: value?.type === "class"
			? value.childForFieldName("body")
			: null;
}

function lineOf(node: Node): number {
	return node.startPosition.row + 1;
}

/** Nested declarations that bind a value; types never hide one. */
const VALUE_DECLARATIONS = new Set([
	"function_declaration",
	"generator_function_declaration",
	"class_declaration",
	"abstract_class_declaration",
	"enum_declaration",
]);

function isDeclaration(type: string): boolean {
	return (
		type === "function_declaration" ||
		type === "generator_function_declaration" ||
		type === "function_signature" ||
		type === "class_declaration" ||
		type === "abstract_class_declaration" ||
		type === "interface_declaration" ||
		type === "type_alias_declaration" ||
		type === "enum_declaration" ||
		type === "lexical_declaration" ||
		type === "variable_declaration"
	);
}

interface Target {
	name: string | undefined;
	receiver: string | null;
	/** The identifier the expression starts from: `z` in `z.string().min`, `foo` in `foo`. */
	root: string | null;
}

/** `foo` → {foo, null}; `a.b` → {b, "a"}; `this.x.y` → {y, "this.x"}; `Foo<T>` → {Foo, null}. */
function splitTarget(node: Node): Target {
	switch (node.type) {
		case "identifier":
		case "type_identifier":
		case "shorthand_property_identifier":
			return { name: node.text, receiver: null, root: node.text };
		case "member_expression":
		case "nested_identifier":
		case "nested_type_identifier": {
			const property = node.childForFieldName("property") ?? node.childForFieldName("name") ?? node.lastNamedChild;
			const object = node.childForFieldName("object") ?? node.childForFieldName("module") ?? node.firstNamedChild;
			const text = object?.text ?? "";
			const name = property?.text.replace(/^#/, "");
			// "?" marks a receiver too complex to name (call chains, literals).
			if (text.length > 80 || !/^[\w$#.]+$/.test(text))
				return { name, receiver: "?", root: object && chainRoot(object) };
			const first = text.split(".", 1)[0] as string;
			return { name, receiver: text, root: first === "this" || first === "super" ? null : first };
		}
		case "generic_type": {
			const inner = node.childForFieldName("name") ?? node.firstNamedChild;
			return inner ? splitTarget(inner) : { name: undefined, receiver: null, root: null };
		}
		case "call_expression": {
			// Mixins: `class A extends mixin(B)` → record the mixin call target.
			const fn = node.childForFieldName("function");
			return fn ? splitTarget(fn) : { name: undefined, receiver: null, root: null };
		}
		default:
			return { name: undefined, receiver: null, root: null };
	}
}

/**
 * The identifier a call chain starts from: `z` in `z.string().min()`, `Date` in `new Date().getTime()`.
 * None through a cast: `(JSON.parse(raw) as Config)` is whatever the cast says, not JSON's.
 */
function chainRoot(node: Node): string | null {
	let current: Node | null = node;
	for (let depth = 0; current && depth < 64; depth++) {
		switch (current.type) {
			case "identifier":
				return current.text;
			case "member_expression":
			case "subscript_expression":
				current = current.childForFieldName("object");
				break;
			case "call_expression":
				current = current.childForFieldName("function");
				break;
			case "new_expression":
				current = current.childForFieldName("constructor");
				break;
			case "parenthesized_expression":
			case "non_null_expression":
			case "await_expression":
				current = current.namedChild(0);
				break;
			default:
				return null;
		}
	}
	return null;
}

function memberNameOf(member: Node): string | undefined {
	return memberName(member.childForFieldName("name"));
}

function memberName(node: Node | null): string | undefined {
	if (!node) return undefined;
	if (node.type === "computed_property_name") return undefined;
	return node.text.replace(/^#/, "").replace(/^["']|["']$/g, "");
}

function stringValue(node: Node | null): string | undefined {
	if (node?.type !== "string") return undefined;
	return node.text.slice(1, -1);
}

function requireSource(value: Node): string | undefined {
	if (value.type !== "call_expression") return undefined;
	const fn = value.childForFieldName("function");
	if (fn?.type !== "identifier" || fn.text !== "require") return undefined;
	const arg = value.childForFieldName("arguments")?.namedChild(0) ?? null;
	return stringValue(arg);
}

function hasToken(node: Node, token: string): boolean {
	for (let i = 0; i < node.childCount; i++) {
		if (node.child(i)?.type === token) return true;
	}
	return false;
}

/** `{ a, b as c }` → [["a","a"], ["b","c"]] as [imported, local]. */
function specifiers(node: Node): [string, string][] {
	const result: [string, string][] = [];
	for (let i = 0; i < node.namedChildCount; i++) {
		const spec = node.namedChild(i);
		if (!spec) continue;
		const name = spec.childForFieldName("name")?.text;
		if (!name) continue;
		const alias = spec.childForFieldName("alias")?.text ?? name;
		result.push([unquote(name), unquote(alias)]);
	}
	return result;
}

function unquote(text: string): string {
	return text.replace(/^["']|["']$/g, "");
}

/** Type of a binding from its annotation or a `new X()` initializer. */
function declaredType(node: Node): string | undefined {
	const annotation = node.childForFieldName("type");
	const fromAnnotation = annotation ? typeName(annotation.namedChild(0)) : undefined;
	if (fromAnnotation) return fromAnnotation;
	let value = node.childForFieldName("value");
	if (value?.type === "await_expression") value = value.namedChild(0);
	if (value?.type === "new_expression") return typeName(value.childForFieldName("constructor"));
	if (value?.type === "call_expression") {
		// Resolved later through the callee's declared return type.
		const fn = value.childForFieldName("function");
		if (fn?.type === "identifier") return `()${fn.text}`;
	}
	return undefined;
}

/**
 * The type a symbol evaluates to: a function's declared return type, or the
 * declared / constructed type of a field, constant or parameter property.
 */
function returnTypeOf(node: Node): string | undefined {
	switch (node.type) {
		case "variable_declarator":
		case "public_field_definition":
		case "field_definition": {
			const value = node.childForFieldName("value");
			if (value && FUNCTION_VALUES.has(value.type)) return returnTypeOf(value);
			return declaredType(node);
		}
		case "property_signature":
		case "required_parameter":
		case "optional_parameter":
			return declaredType(node);
		default:
			return typeName(node.childForFieldName("return_type")?.namedChild(0) ?? null);
	}
}

function typeName(node: Node | null): string | undefined {
	if (!node) return undefined;
	if (node.type === "type_identifier" || node.type === "identifier") return node.text;
	if (node.type === "generic_type") {
		const name = node.childForFieldName("name") ?? node.firstNamedChild;
		// Promise<Foo> → Foo, so `await f()` gets the awaited type.
		if (name?.text === "Promise") return typeName(node.childForFieldName("type_arguments")?.namedChild(0) ?? null);
		return typeName(name);
	}
	return undefined;
}

/** `this.x` types from typed fields and constructor parameter properties. */
function fieldTypes(body: Node): Map<string, string> {
	const types = new Map<string, string>();
	for (let i = 0; i < body.namedChildCount; i++) {
		const member = body.namedChild(i);
		if (!member) continue;
		if (member.type === "public_field_definition" || member.type === "field_definition") {
			const name = member.childForFieldName("name") ?? member.childForFieldName("property");
			const type = declaredType(member);
			if (name && type) types.set(`this.${name.text.replace(/^#/, "")}`, type);
		}
		if (member.type === "method_definition" && member.childForFieldName("name")?.text === "constructor") {
			const params = member.childForFieldName("parameters");
			for (let j = 0; j < (params?.namedChildCount ?? 0); j++) {
				const param = params?.namedChild(j);
				if (!param || !hasModifier(param)) continue;
				const name = param.childForFieldName("pattern");
				const type = declaredType(param);
				if (name?.type === "identifier" && type) types.set(`this.${name.text}`, type);
			}
		}
	}
	return types;
}

function hasModifier(param: Node): boolean {
	for (let i = 0; i < param.childCount; i++) {
		const type = param.child(i)?.type;
		if (type === "accessibility_modifier" || type === "readonly" || type === "override_modifier") return true;
	}
	return false;
}

/**
 * Scans top-level statements once to find `bun:test` bindings, external runner
 * imports and local declarations before walking test/suite/hook calls.
 */
function scanTestImports(root: Node): TestImports {
	const result: TestImports = {
		bunBindings: new Map(),
		bunNamespaces: new Set(),
		externalBindings: new Map(),
		externalNamespaces: new Map(),
		localNames: new Set(),
	};

	const recordImport = (source: string, imported: string, local: string) => {
		if (source === "bun:test") {
			if (imported === "*") result.bunNamespaces.add(local);
			else if (TEST_APIS.has(imported as TestApi)) result.bunBindings.set(local, imported as TestApi);
			return;
		}
		if (source.startsWith(".") || source.startsWith("/")) {
			result.localNames.add(local);
			return;
		}
		if (imported === "*") {
			result.externalNamespaces.set(local, source);
		} else if (TEST_APIS.has(imported as TestApi)) {
			result.externalBindings.set(local, { api: imported as TestApi, runner: source });
		} else {
			result.localNames.add(local);
		}
	};

	const recordDecl = (decl: Node) => {
		if (decl.type === "lexical_declaration" || decl.type === "variable_declaration") {
			for (let j = 0; j < decl.namedChildCount; j++) {
				const declarator = decl.namedChild(j);
				if (declarator?.type !== "variable_declarator") continue;
				const nameNode = declarator.childForFieldName("name");
				const value = declarator.childForFieldName("value");
				if (!nameNode) continue;
				const required = value ? requireSource(value) : undefined;
				if (required !== undefined) {
					if (nameNode.type === "identifier") {
						recordImport(required, "*", nameNode.text);
					} else if (nameNode.type === "object_pattern") {
						for (let k = 0; k < nameNode.namedChildCount; k++) {
							const prop = nameNode.namedChild(k);
							if (prop?.type === "shorthand_property_identifier_pattern") {
								recordImport(required, prop.text, prop.text);
							} else if (prop?.type === "pair_pattern") {
								const key = prop.childForFieldName("key")?.text;
								const val = prop.childForFieldName("value");
								if (key && val?.type === "identifier") recordImport(required, key, val.text);
							}
						}
					}
					continue;
				}
				if (nameNode.type === "identifier") result.localNames.add(nameNode.text);
			}
			return;
		}
		const name = decl.childForFieldName("name")?.text;
		if (name) result.localNames.add(name);
	};

	for (let i = 0; i < root.namedChildCount; i++) {
		const stmt = root.namedChild(i);
		if (!stmt) continue;
		if (stmt.type === "import_statement") {
			const source = stringValue(stmt.childForFieldName("source"));
			if (source === undefined) continue;
			for (let j = 0; j < stmt.namedChildCount; j++) {
				const clause = stmt.namedChild(j);
				if (clause?.type !== "import_clause") continue;
				for (let k = 0; k < clause.namedChildCount; k++) {
					const part = clause.namedChild(k);
					if (!part) continue;
					if (part.type === "identifier") {
						recordImport(source, "default", part.text);
					} else if (part.type === "namespace_import") {
						const local = part.namedChild(0)?.text;
						if (local) recordImport(source, "*", local);
					} else if (part.type === "named_imports") {
						for (const [imported, local] of specifiers(part)) recordImport(source, imported, local);
					}
				}
			}
		} else if (stmt.type === "export_statement") {
			const decl = stmt.childForFieldName("declaration");
			if (decl) recordDecl(decl);
		} else if (isDeclaration(stmt.type)) {
			recordDecl(stmt);
		}
	}
	return result;
}

/** Recognizes `describe`/`test`/`it`/hook calls from `bun:test`, external runners or bare globals. */
function matchTestCall(node: Node, imports: TestImports): MatchedTestCall | undefined {
	let target = node.childForFieldName("function");
	let curriedArgs: Node | null = null;
	if (target?.type === "call_expression") {
		curriedArgs = target.childForFieldName("arguments");
		target = target.childForFieldName("function");
	}
	if (!target) return undefined;

	const chain = memberChain(target);
	if (!chain || chain.length === 0) return undefined;

	const head = chain[0] as string;
	let api: TestApi | undefined;
	let runner = "bun:test";
	let isBunTest = false;
	let modStart = 1;

	if (imports.bunBindings.has(head)) {
		api = imports.bunBindings.get(head);
		isBunTest = true;
	} else if (imports.bunNamespaces.has(head)) {
		const second = chain[1];
		if (!second || !TEST_APIS.has(second as TestApi)) return undefined;
		api = second as TestApi;
		isBunTest = true;
		modStart = 2;
	} else if (imports.externalBindings.has(head)) {
		const binding = imports.externalBindings.get(head);
		if (!binding) return undefined;
		api = binding.api;
		runner = binding.runner;
	} else if (imports.externalNamespaces.has(head)) {
		const second = chain[1];
		if (!second || !TEST_APIS.has(second as TestApi)) return undefined;
		api = second as TestApi;
		runner = imports.externalNamespaces.get(head) ?? "external";
		modStart = 2;
	} else if (!imports.localNames.has(head) && TEST_APIS.has(head as TestApi)) {
		api = head as TestApi;
		runner = "global";
	} else {
		return undefined;
	}

	if (!api) return undefined;
	const modifiers = chain.slice(modStart);
	const isHook = HOOK_APIS.has(api);
	if (isHook) {
		if (modifiers.length > 0 || curriedArgs !== null) return undefined;
		return {
			api,
			kind: "hook",
			runner,
			isBunTest,
			dynamic: false,
			todo: false,
			calleeLabel: api,
			curriedArgs: null,
		};
	}

	const allowed = api === "describe" ? SUITE_MODIFIERS : TEST_MODIFIERS;
	for (const mod of modifiers) {
		if (!allowed.has(mod)) return undefined;
	}
	const lastMod = modifiers.at(-1);
	if (curriedArgs !== null && (!lastMod || !CURRIED_MODIFIERS.has(lastMod))) return undefined;
	// An uninvoked curried call like `test.each(rows)` without the outer `(...)` is not a test body yet.
	if (curriedArgs === null && lastMod && CURRIED_MODIFIERS.has(lastMod)) return undefined;

	const kind: TestFallbackKind = api === "describe" ? "suite" : "test";
	const calleeLabel = modifiers.length > 0 ? `${api}.${modifiers.join(".")}` : api;
	return {
		api,
		kind,
		runner,
		isBunTest,
		dynamic: modifiers.includes("each"),
		todo: modifiers.includes("todo"),
		calleeLabel,
		curriedArgs,
	};
}

/** `a.b.c` → `["a", "b", "c"]`; returns undefined for non-identifier chains. */
function memberChain(node: Node): string[] | undefined {
	if (node.type === "identifier") return [node.text];
	if (node.type === "member_expression") {
		const obj = node.childForFieldName("object");
		const prop = node.childForFieldName("property");
		if (!obj || !prop || prop.type !== "property_identifier") return undefined;
		const prefix = memberChain(obj);
		if (!prefix) return undefined;
		prefix.push(prop.text);
		return prefix;
	}
	return undefined;
}

/** Guards bare-global / external-runner fallback detection against ordinary function calls. */
function looksLikeTestCall(match: MatchedTestCall, args: Node): boolean {
	if (match.kind === "hook") {
		const first = args.namedChild(0);
		return first !== null && (FUNCTION_VALUES.has(first.type) || first.type === "identifier");
	}
	if (match.todo && args.namedChildCount >= 1) return true;
	if (args.namedChildCount < 2) return false;
	for (let i = 1; i < args.namedChildCount; i++) {
		const arg = args.namedChild(i);
		if (arg && (FUNCTION_VALUES.has(arg.type) || arg.type === "identifier")) return true;
	}
	return false;
}

/** Extracts a static non-empty string literal (quoted string or substitution-free template literal). */
function staticStringValue(node: Node | null): string | undefined {
	if (!node) return undefined;
	if (node.type === "string") {
		const text = node.text.slice(1, -1);
		return text.length > 0 ? text : undefined;
	}
	if (node.type === "template_string") {
		for (let i = 0; i < node.namedChildCount; i++) {
			if (node.namedChild(i)?.type === "template_substitution") return undefined;
		}
		const text = node.text.slice(1, -1);
		return text.length > 0 ? text : undefined;
	}
	return undefined;
}

function formatTestSignature(callee: string, name: string): string {
	const sig = `${callee}(${JSON.stringify(name)})`;
	return sig.length > 160 ? `${sig.slice(0, 157)}...` : sig;
}
