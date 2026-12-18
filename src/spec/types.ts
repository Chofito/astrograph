export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface SourceLocation {
	line: number;
	col: number;
}

export type DiagnosticStage = "io" | "yaml" | "schema" | "semantic";

export interface SpecDiagnostic {
	stage: DiagnosticStage;
	message: string;
	file: string;
	location?: SourceLocation;
	pointer?: string;
}

export interface SpecOperation {
	id: string;
	title: string;
	description?: string;
}

export interface SpecExample {
	name: string;
	operation?: string;
	input: JsonValue;
	expected: JsonValue;
}

export interface SpecRule {
	id: string;
	title: string;
	rationale: string;
	operations: string[];
	examples: SpecExample[];
}

export interface SpecDocument {
	version: 1;
	operations: SpecOperation[];
	rules: SpecRule[];
}

export interface PlannedCheck {
	ruleId: string;
	exampleName: string;
	operations: string[];
	status: "planned";
	evidence: "none";
}

export interface SpecValidationSuccess {
	ok: true;
	file: string;
	document: SpecDocument;
	plannedChecks: PlannedCheck[];
	sourceMap?: {
		values: Map<string, SourceLocation>;
		keys: Map<string, SourceLocation>;
	};
	diagnostics: [];
}

export interface SpecValidationFailure {
	ok: false;
	file: string;
	diagnostics: SpecDiagnostic[];
}

export type SpecValidationResult = SpecValidationSuccess | SpecValidationFailure;
