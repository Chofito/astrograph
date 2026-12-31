import { expect, test } from "bun:test";
import { summarizeTranscript } from "../scripts/transcript";

const lines = (...events: object[]) => events.map((e) => JSON.stringify(e)).join("\n");
const use = (id: string, name: string) => ({
	type: "assistant",
	message: { content: [{ type: "tool_use", id, name, input: {} }] },
});
const answer = (id: string, content: unknown, is_error = false) => ({
	type: "user",
	message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] },
});

test("adds up Astrograph answers over the task and leaves out what the host and other tools add", () => {
	const summary = summarizeTranscript(
		lines(
			{ type: "system", subtype: "init", mcp_servers: [{ name: "astrograph", status: "connected" }] },
			use("a", "mcp__astrograph__astrograph_rules"),
			answer("a", [{ type: "text", text: "x".repeat(400) }]),
			use("b", "Read"),
			answer("b", "y".repeat(9000)),
			use("c", "mcp__astrograph__astrograph_rules"),
			answer("c", [{ type: "text", text: "x".repeat(400) }]),
			use("d", "mcp__astrograph__astrograph_node"),
			answer("d", "z".repeat(40), true),
			use("e", "mcp__astrograph__astrograph_search"),
			{ type: "user", message: { content: "plain text prompt" } },
			{ type: "result", is_error: false, usage: { input_tokens: 50_000 } },
		),
	);
	expect(summary).toMatchObject({
		calls: 5,
		astrographCalls: 4,
		astrographTokens: 210, // the repeated answer counts twice, the error once
		astrographMaxTokens: 100,
		astrographUnanswered: 1,
		mcpConnected: true,
	});
	expect(summary.result?.is_error).toBe(false);
});

test("a run without Astrograph reports zero", () => {
	const summary = summarizeTranscript(lines(use("a", "Read"), answer("a", "text")));
	expect(summary).toMatchObject({ calls: 1, astrographCalls: 0, astrographTokens: 0, astrographMaxTokens: 0 });
	expect(summary.mcpConnected).toBe(false);
});
