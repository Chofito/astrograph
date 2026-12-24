import type { JsonValue, SpecDocument } from "./types";
import { canonicalJson } from "./validate";

function text(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replace(/[\\|*_~[\]`]/g, "\\$&")
		.replace(/\r\n?|\n/g, "<br>");
}

function jsonCell(value: JsonValue): string {
	// GFM splits a table at unescaped pipes, even inside a code span.
	const json = canonicalJson(value).replaceAll("|", "\\|");
	let fence = "`";
	for (const run of json.matchAll(/`+/g)) {
		if (run[0].length >= fence.length) fence = `${run[0]}\``;
	}
	return fence + json + fence;
}

/** A view of the validated document alone, independent of checkout and observation state. */
export function renderSpecMarkdown(spec: SpecDocument): string {
	const ids = spec.rules.map((rule) => rule.id).sort();
	const operations = new Map(spec.operations.map((op) => [op.id, op]));
	const lines = [
		`<!-- astrograph:generated rules=${ids.join(",")} -->`,
		"",
		"# Rule specifications",
		"",
		"Planned examples only. No implementation evidence.",
	];

	for (const rule of spec.rules) {
		lines.push(
			"",
			`## \`${rule.id}\` — ${text(rule.title)}`,
			"",
			`**Rationale** ${text(rule.rationale.trim())}`,
			"",
			"**Operations**",
			"",
		);
		for (const id of rule.operations) {
			const op = operations.get(id);
			if (op) lines.push(`- \`${id}\` — ${text(op.title)}`);
		}
		lines.push("", "| Example | Operation | Input | Expected |", "| --- | --- | --- | --- |");
		for (const example of rule.examples) {
			const operation = example.operation ? `\`${example.operation}\`` : "All";
			lines.push(
				`| ${text(example.name)} | ${operation} | ${jsonCell(example.input)} | ${jsonCell(example.expected)} |`,
			);
		}
	}

	return `${lines.join("\n")}\n`;
}
