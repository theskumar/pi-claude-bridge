// Real SDK and Claude Code against a local API stub: what the Durable provider's requests hold.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeContext } from "@earendil-works/pi-ai";
import { createDurableProvider } from "../src/durable.ts";

const root = mkdtempSync(join(tmpdir(), "durable-native-"));
const cwd = join(root, "work"); mkdirSync(cwd);
const requests = [];
const server = createServer(async (request, response) => {
	const chunks = [];
	for await (const chunk of request) chunks.push(chunk);
	if (request.method !== "POST" || !request.url.startsWith("/v1/messages") || request.url.includes("count_tokens")) {
		response.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}');
		return;
	}
	const body = JSON.parse(Buffer.concat(chunks).toString());
	requests.push({ body, userAgent: request.headers["user-agent"] });
	const event = (type, fields) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
	response.writeHead(200, { "content-type": "text/event-stream" });
	response.end([
		event("message_start", { message: { id: `msg_${requests.length}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }),
		event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
		event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ACK" } }),
		event("content_block_stop", { index: 0 }),
		event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }),
		event("message_stop", {}),
	].join(""));
});
let provider;
before(async () => {
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	// CLAUDE_BRIDGE_TEST_EXECUTABLE runs these against another Claude Code than the SDK's own.
	const executable = process.env.CLAUDE_BRIDGE_TEST_EXECUTABLE;
	provider = createDurableProvider({ ...(executable ? { pathToClaudeCodeExecutable: executable, resumeInline: true } : {}), cwd, claudeConfigDir: join(root, "claude"), timeoutMs: 30_000, env: {
		ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: "offline-test", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1",
	} });
});
after(async () => {
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
	rmSync(root, { recursive: true, force: true });
});

const user = (content) => ({ role: "user", content, timestamp: 1 });
const tool = { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } };
const call = { role: "assistant", content: [{ type: "toolCall", id: "toolu_a", name: "read", arguments: { path: "a" } }], provider: "x", api: "x", model: "x", stopReason: "toolUse", timestamp: 1 };
const result = { role: "toolResult", toolCallId: "toolu_a", toolName: "read", content: [{ type: "text", text: "RESULT-A" }], isError: false, timestamp: 1 };

for (const [name, messages, expected] of [
	["a tool result", [user("read a"), call, result], ["RESULT-A", "Continue from the recorded"]],
	["a tool result and a new message", [user("read a"), call, result, user("STEER")], ["RESULT-A", "STEER"]],
	["an unanswered message", [user("FIRST"), user("SECOND")], ["FIRST", "SECOND"]],
]) test(`no synthetic reply after ${name}; tools are served`, { timeout: 40_000 }, async () => {
	const from = requests.length;
	const model = provider.getModels().find((m) => m.id === "claude-haiku-4-5");
	const answer = await provider.streamSimple(model, normalizeContext({ messages, tools: [tool] })).result();
	assert.equal(answer.stopReason, "stop", answer.errorMessage);
	const sent = requests.slice(from).filter(({ body }) => JSON.stringify(body.messages).includes(expected.at(-1)));
	assert.equal(sent.length, 1);
	const text = JSON.stringify(sent[0].body.messages);
	for (const part of expected) assert.equal(text.split(part).length, 2, `${part} once`);
	assert.doesNotMatch(text, /No response requested/);
	assert.doesNotMatch(text, /You have no tools/);
	assert.ok(sent[0].body.tools.some((t) => t.name === "mcp__custom-tools__read"));
	assert.notEqual(sent[0].body.thinking?.type, "enabled");
	assert.doesNotMatch(sent[0].userAgent ?? "", /\bcli\)/);
});

test("each generation repeats the previous request and only adds to its end, so the prompt cache is reused", { timeout: 60_000 }, async () => {
	const model = provider.getModels().find((m) => m.id === "claude-opus-5-5");
	const step = (n) => [
		{ ...call, content: [{ type: "text", text: `step ${n}` }, { ...call.content[0], id: `toolu_${n}` }] },
		{ ...result, toolCallId: `toolu_${n}`, content: [{ type: "text", text: `RESULT-${n}` }] },
	];
	const done = { ...call, content: [{ type: "text", text: "done" }], stopReason: "stop" };
	const history = [user("start"), ...step(1), ...step(2)];
	const from = requests.length;
	for (const messages of [history.slice(0, 1), history.slice(0, 3), history, [...history, done, user("next")]]) {
		const answer = await provider.streamSimple(model, normalizeContext({ systemPrompt: "SYS", messages, tools: [tool] }), { reasoning: "low" }).result();
		assert.equal(answer.stopReason, "stop", answer.errorMessage);
	}
	const blocks = ({ body }) => body.messages.flatMap(({ role, content }) =>
		(typeof content === "string" ? [{ type: "text", text: content }] : content).map(({ cache_control, ...block }) => JSON.stringify({ role, ...block })));
	const sent = requests.slice(from);
	assert.equal(sent.length, 4);
	for (let i = 1; i < sent.length; i++) {
		const before = blocks(sent[i - 1]);
		assert.deepEqual(blocks(sent[i]).slice(0, before.length), before, `request ${i} changed what request ${i - 1} sent`);
		assert.deepEqual(sent[i].body.system, sent[i - 1].body.system);
		assert.deepEqual(sent[i].body.tools, sent[i - 1].body.tools);
		assert.ok(sent[i].body.messages.at(-1).content.at(-1).cache_control, "the newest block is not cached");
	}
	const left = readdirSync(join(root, "claude", "projects"), { recursive: true }).filter((name) => name.endsWith(".jsonl"));
	assert.deepEqual(left, [], "session files left behind");
});
