/** What one eval run did, read from Claude Code's `stream-json` transcript. */
import { estimateTokens } from "../src/format";

export interface TranscriptSummary {
	calls: number;
	astrographCalls: number;
	/**
	 * Estimated tokens (characters / 4) of every Astrograph answer in the run added up: errors and
	 * repeated answers included, each counted once however many turns the host keeps it in context.
	 */
	astrographTokens: number;
	/** The largest single answer: the number `maxTokens` bounds. */
	astrographMaxTokens: number;
	/** Calls whose answer is not in the transcript (the run stopped first), so not in the totals. */
	astrographUnanswered: number;
	mcpConnected: boolean;
	result?: Record<string, unknown>;
}

interface Block {
	type: string;
	id?: string;
	name?: string;
	tool_use_id?: string;
	content?: string | { type: string; text?: string }[];
}

export function summarizeTranscript(transcript: string): TranscriptSummary {
	let calls = 0;
	let mcpConnected = false;
	let result: Record<string, unknown> | undefined;
	/** Astrograph call ID → tokens of its answer. */
	const answers = new Map<string, number | undefined>();
	for (const line of transcript.split("\n")) {
		if (!line.trim()) continue;
		const event = JSON.parse(line);
		if (event.type === "system" && event.subtype === "init") {
			mcpConnected ||= !!event.mcp_servers?.some(
				(s: { name: string; status: string }) => s.name === "astrograph" && s.status === "connected",
			);
		} else if (event.type === "result") result = event;
		if (event.type !== "assistant" && event.type !== "user") continue;
		const content = event.message?.content;
		for (const block of (Array.isArray(content) ? content : []) as Block[]) {
			if (block.type === "tool_use") {
				calls++;
				if (String(block.name).startsWith("mcp__astrograph")) answers.set(String(block.id), undefined);
			} else if (block.type === "tool_result" && answers.has(String(block.tool_use_id))) {
				const text =
					typeof block.content === "string" ? block.content : (block.content ?? []).map((c) => c.text ?? "").join("");
				answers.set(String(block.tool_use_id), estimateTokens(text));
			}
		}
	}
	const sizes = [...answers.values()].filter((n) => n !== undefined);
	return {
		calls,
		astrographCalls: answers.size,
		astrographTokens: sizes.reduce((sum, n) => sum + n, 0),
		astrographMaxTokens: Math.max(0, ...sizes),
		astrographUnanswered: answers.size - sizes.length,
		mcpConnected,
		result,
	};
}
