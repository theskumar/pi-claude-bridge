import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeContext, createModels } from "@earendil-works/pi-ai";
import { openSession } from "cc-session-io";
import { createDurableProvider, registerDurableProvider, DURABLE_PROVIDER_ID } from "../src/durable.ts";

const user = (text) => ({ role: "user", content: text, timestamp: 1 });
const assistant = (content) => ({ role: "assistant", content, api: DURABLE_PROVIDER_ID, provider: DURABLE_PROVIDER_ID, model: "claude-sonnet-4-6", timestamp: 2, stopReason: "toolUse" });
const result = (id, text, isError = false) => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text }], isError, timestamp: 3 });
const tool = { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };
const fixtures = (name) => readFileSync(new URL(`./fixtures/sdk-streams/${name}.jsonl`, import.meta.url), "utf8").trim().split("\n").map(JSON.parse);
const textFrames = () => fixtures("text");
function setup(t, route = textFrames, extra = {}) {
	const root = mkdtempSync(join(tmpdir(), "durable-provider-test-"));
	const cwd = join(root, "work"); mkdirSync(cwd);
	const claudeConfigDir = join(root, "claude");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const requests = [];
	const mockQuery = (request) => {
		const record = { request, closed: false, seen: 0 };
		requests.push(record);
		return {
			close() { record.closed = true; },
			async *[Symbol.asyncIterator]() {
				record.prompt = [];
				// An inline resume sends nothing on stdin and keeps it open until the query closes.
				record.inline = request.options.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN === "1";
				if (!record.inline) for await (const frame of request.prompt) record.prompt.push(frame);
				if (request.options.resume) {
					const imported = openSession({ sessionId: request.options.resume, projectPath: request.options.cwd, claudeDir: request.options.env.CLAUDE_CONFIG_DIR });
					record.history = imported.messages.map((record) => ({ role: record.message.role, content: record.message.content }));
					record.path = imported.jsonlPath;
				}
				for await (const frame of route(record)) { record.seen++; yield frame; }
			},
		};
	};
	const provider = createDurableProvider({ cwd, claudeConfigDir, query: mockQuery, ...extra });
	const model = provider.getModels().find((model) => model.id === "claude-sonnet-4-6");
	return { root, cwd, claudeConfigDir, provider, model, requests };
}
async function run(s, context, options = {}) {
	const stream = s.provider.streamSimple(s.model, normalizeContext(context), options);
	const events = [];
	for await (const event of stream) events.push(event.type);
	return { message: await stream.result(), events };
}

test("native registration supports MutableModels and Pocket's structural ModelRuntime interface", async (t) => {
	const s = setup(t);
	const models = createModels();
	const provider = registerDurableProvider(models, { cwd: s.cwd });
	assert.equal(models.getProvider(DURABLE_PROVIDER_ID), provider);
	assert.ok((await models.getAvailable()).some((model) => model.provider === DURABLE_PROVIDER_ID));
	let registered;
	assert.equal(registerDurableProvider({ registerNativeProvider(p) { registered = p; } }, { cwd: s.cwd }), registered);
});

test("recorded SDK text stream returns one answer and usage; no CLI capture needed", async (t) => {
	const s = setup(t);
	const { message, events } = await run(s, { messages: [user("Reply OK")] });
	assert.equal(message.stopReason, "stop");
	assert.ok(message.content.some((block) => block.type === "text"));
	assert.ok(message.usage.totalTokens > 0);
	assert.equal(events[0], "start");
	assert.equal(events.at(-1), "done");
	assert.equal(s.requests[0].closed, true);
	assert.equal(s.requests[0].request.options.resume, undefined);
});

test("parallel host calls captured through full message_stop without executing a tool", async (t) => {
	const frames = fixtures("parallel-tools");
	const s = setup(t, () => frames);
	const { message, events } = await run(s, { messages: [user("Read three files")], tools: [tool] });
	assert.equal(message.stopReason, "toolUse");
	const calls = message.content.filter((block) => block.type === "toolCall");
	assert.equal(calls.length, 3);
	assert.deepEqual(calls.map((call) => call.name), ["read", "read", "read"]);
	assert.ok(calls.every((call) => typeof call.arguments.path === "string"));
	assert.equal(new Set(calls.map((call) => call.id)).size, 3);
	assert.equal(events.filter((type) => type === "toolcall_end").length, 3);
	assert.equal(s.requests[0].seen, frames.findIndex((frame) => frame.type === "stream_event" && frame.event.type === "message_stop") + 1);
	assert.equal(s.requests[0].closed, true);
	const opts = s.requests[0].request.options;
	assert.deepEqual(opts.tools, []);
	assert.deepEqual(opts.settingSources, []);
	assert.equal(opts.settings.disableAllHooks, true);
	assert.equal(opts.settings.autoMemoryEnabled, false);
	assert.equal(opts.env.ENABLE_CLAUDEAI_MCP_SERVERS, "0");
	assert.equal(opts.persistSession, false);
});

test("tool results rebuild full history under a fresh session and delete the import", async (t) => {
	const s = setup(t);
	const calls = [{ type: "toolCall", id: "call:1", name: "read", arguments: { path: "one" } }, { type: "toolCall", id: "call:2", name: "read", arguments: { path: "two" } }];
	const messages = [user("Read files"), assistant(calls), result("call:2", "TWO", true), user("Also remember STEER"), result("call:1", "ONE")];
	await run(s, { messages, tools: [tool] }, { sessionId: "same-host-session" });
	await run(s, { messages, tools: [tool] }, { sessionId: "same-host-session" });
	const [a, b] = s.requests;
	assert.notEqual(a.request.options.resume, b.request.options.resume);
	assert.deepEqual(a.history, b.history);
	assert.equal(a.history[1].content[0].name, "mcp__custom-tools__read");
	assert.equal(a.history[2].content.length, 2);
	assert.equal(a.history[2].content[0].content, "TWO");
	assert.equal(a.history[2].content[0].is_error, true);
	assert.equal(a.history[3].content, "Also remember STEER");
	assert.equal(existsSync(a.path), false);
	assert.equal(existsSync(b.path), false);
	assert.equal(a.inline, true);
	assert.deepEqual(a.prompt, []);
	assert.match(JSON.stringify(a.history.at(-1)), /Continue from the recorded/);
});

test("last user text/images sent exactly once and prior images survive import", async (t) => {
	const s = setup(t);
	const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
	const last = { ...user(""), content: [{ type: "text", text: "NEW" }, image] };
	await run(s, { messages: [{ ...user(""), content: [image] }, assistant([{ type: "text", text: "old answer" }]), last] });
	const request = s.requests[0];
	assert.equal(request.history.length, 2);
	assert.equal(request.history[0].content[0].source.data, image.data);
	assert.equal(request.prompt[0].message.content[0].text, "NEW");
	assert.equal(request.prompt[0].message.content[1].source.data, image.data);
});

test("system section patches and tool changes replay without coding-agent section sorting", async (t) => {
	const s = setup(t);
	await run(s, { messages: [
		{ role: "system", content: "BASE", sections: { custom: "FIRST", preamble: "SECOND", removed: "OLD" }, toolsAdded: [tool], timestamp: 0 },
		user("old"),
		{ role: "system", content: "", sections: { removed: null, custom: "CHANGED" }, toolsRemoved: ["read"], timestamp: 1 },
		user("new"),
	] });
	const options = s.requests[0].request.options;
	assert.match(options.systemPrompt, /BASE/);
	assert.ok(options.systemPrompt.indexOf("CHANGED") < options.systemPrompt.indexOf("SECOND"));
	assert.doesNotMatch(options.systemPrompt, /OLD/);
	// "old" has no answer, so "new" is written into the import after it.
	assert.deepEqual(s.requests[0].history.map(({ role }) => role), ["user", "user"]);
});

test("concurrent generations and factory restart do not share mirrors, captures or cwd", async (t) => {
	const s = setup(t, async function* () { await new Promise((resolve) => setTimeout(resolve, 10)); yield* textFrames(); }, {
		cwd: ({ sessionId }) => join(s.root, sessionId),
	});
	mkdirSync(join(s.root, "a")); mkdirSync(join(s.root, "b"));
	const history = (id) => ({ messages: [user(id), assistant([{ type: "text", text: id }]), user("continue")] });
	await Promise.all([run(s, history("A"), { sessionId: "a" }), run(s, history("B"), { sessionId: "b" })]);
	assert.notEqual(s.requests[0].request.options.resume, s.requests[1].request.options.resume);
	assert.notEqual(s.requests[0].request.options.cwd, s.requests[1].request.options.cwd);
	assert.equal(s.requests[0].history[0].content, "A");
	assert.equal(s.requests[1].history[0].content, "B");
	const fresh = setup(t);
	assert.equal((await run(fresh, history("A"))).message.stopReason, "stop");
});

test("abort before setup and during query end with error events and cleanup", async (t) => {
	const s = setup(t, async function* (record) {
		await new Promise((resolve) => record.request.options.abortController.signal.addEventListener("abort", resolve, { once: true }));
		throw new Error("SDK aborted");
	});
	const already = new AbortController(); already.abort();
	assert.equal((await run(s, { messages: [user("hello")] }, { signal: already.signal })).message.stopReason, "aborted");
	assert.equal(s.requests.length, 0);
	const during = new AbortController();
	const pending = run(s, { messages: [user("prior"), assistant([{ type: "text", text: "answer" }]), user("hello")] }, { signal: during.signal });
	setTimeout(() => during.abort(), 20);
	assert.equal((await pending).message.stopReason, "aborted");
	assert.equal(s.requests[0].closed, true);
	assert.equal(existsSync(s.requests[0].path), false);
});

test("deadline and SDK failures are terminal, not unhandled rejections", async (t) => {
	const s = setup(t, async function* (record) {
		await new Promise((resolve) => record.request.options.abortController.signal.addEventListener("abort", resolve, { once: true }));
		throw new Error("abort");
	}, { timeoutMs: 10 });
	const { message } = await run(s, { messages: [user("hello")] });
	assert.equal(message.stopReason, "error");
	assert.match(message.errorMessage, /timed out/);
	const bad = setup(t, () => { throw new Error("bad SDK"); });
	assert.match((await run(bad, { messages: [user("hello")] })).message.errorMessage, /bad SDK/);
});

test("unserved tool, malformed schema, missing barrier and truncated stream fail closed", async (t) => {
	const unserved = setup(t, () => fixtures("single-tool"));
	assert.match((await run(unserved, { messages: [user("tool")] })).message.errorMessage, /unserved tool/);
	assert.match((await run(unserved, { messages: [user("tool")], tools: [{ ...tool, parameters: { type: "string" } }] })).message.errorMessage, /object schema/);
	const noEvents = setup(t, () => [{ type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "mcp__custom-tools__read", input: {} }] } }]);
	assert.match((await run(noEvents, { messages: [user("tool")], tools: [tool] })).message.errorMessage, /omitted partial events/);
	const truncated = setup(t, () => textFrames().slice(0, 2));
	assert.equal((await run(truncated, { messages: [user("hello")] })).message.stopReason, "error");
});

test("transport/deadline validation and hung SDK/resolver cancellation are bounded", async (t) => {
	const s = setup(t);
	for (const timeoutMs of [0, -1, Infinity, NaN, 2_147_483_648]) {
		assert.throws(() => createDurableProvider({ cwd: s.cwd, timeoutMs }), /timeoutMs/);
		assert.equal((await run(s, { messages: [user("hello")] }, { timeoutMs })).message.stopReason, "error");
	}
	assert.match((await run(s, { messages: [user("hello")] }, { transport: "websocket" })).message.errorMessage, /Unsupported transport/);
	assert.equal((await run(s, { messages: [user("hello")] }, { transport: "sse" })).message.stopReason, "stop");
	const resolver = setup(t, textFrames, { cwd: () => new Promise(() => {}), timeoutMs: 10 });
	assert.match((await run(resolver, { messages: [user("hello")] })).message.errorMessage, /timed out/);
	const hung = setup(t, async function* () { await new Promise(() => {}); }, { timeoutMs: 10 });
	assert.match((await run(hung, { messages: [user("hello")] })).message.errorMessage, /timed out/);
	assert.equal(hung.requests[0].closed, true);
});

test("compaction options accepted with explicit unsupported maxTokens diagnostic; null effort respected", async (t) => {
	const s = setup(t);
	const limited = { ...s.model, thinkingLevelMap: { high: null } };
	const stream = s.provider.streamSimple(limited, normalizeContext({ messages: [user("Summarize")] }), { maxTokens: 4096, reasoning: "high" });
	const answer = await stream.result();
	assert.equal(answer.stopReason, "stop");
	assert.equal(answer.diagnostics[0].details.option, "maxTokens");
	assert.equal(s.requests[0].request.options.effort, undefined);
	assert.equal((await run(s, { messages: [user("hello")] }, { deferred: true })).message.stopReason, "error");
});

test("prompt goes inline only after a user or tool-result record", async (t) => {
	const s = setup(t);
	await run(s, { messages: [user("unanswered"), user("NEXT")] });
	await run(s, { messages: [user("asked"), assistant([{ type: "text", text: "answered" }]), user("NEXT")] });
	await run(s, { messages: [user("unanswered"), user("/compact")] });
	const [inline, answered, slash] = s.requests;
	assert.equal(inline.inline, true);
	assert.equal(JSON.stringify(inline.history).split("NEXT").length, 2);
	assert.equal(inline.request.options.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS, "0");
	for (const request of [answered, slash]) {
		assert.equal(request.inline, false);
		assert.equal(request.prompt.length, 1);
	}
	const alternate = setup(t, textFrames, { pathToClaudeCodeExecutable: "/other/claude" });
	await run(alternate, { messages: [user("unanswered"), user("NEXT")] });
	assert.equal(alternate.requests[0].inline, false);
	const capable = setup(t, textFrames, { pathToClaudeCodeExecutable: "/other/claude", resumeInline: true });
	await run(capable, { messages: [user("unanswered"), user("NEXT")] });
	assert.equal(capable.requests[0].inline, true);
});

const init = { type: "system", subtype: "init", apiKeySource: "none" };
const limits = (info) => ({ type: "rate_limit_event", rate_limit_info: { status: "allowed", isUsingOverage: false, overageInUse: false, ...info } });

test("an answer billed to usage credits fails when asked to, also one that calls tools", async (t) => {
	const tools = fixtures("parallel-tools").filter((frame) => frame.type !== "rate_limit_event" && frame.subtype !== "init");
	const stop = tools.findIndex((frame) => frame.event?.type === "message_stop") + 1;
	const answered = (info) => () => [init, ...tools.slice(0, stop), limits(info), ...tools.slice(stop)];
	const ask = { messages: [user("read")], tools: [tool] };
	for (const info of [{ overageInUse: true }, { isUsingOverage: true }]) {
		const { message } = await run(setup(t, answered(info), { stopOnUsageCredits: true }), ask);
		assert.equal(message.stopReason, "error");
		assert.match(message.errorMessage, /billing/);
	}
	assert.equal((await run(setup(t, answered({}), { stopOnUsageCredits: true }), ask)).message.stopReason, "toolUse");
	assert.equal((await run(setup(t, answered({ overageInUse: true })), ask)).message.stopReason, "toolUse");
});

test("redacted thinking is kept as redacted instead of failing the answer", async (t) => {
	const event = (event) => ({ type: "stream_event", event });
	const s = setup(t, () => [
		event({ type: "message_start", message: { id: "m", model: "claude-sonnet-4-6", usage: { input_tokens: 1, output_tokens: 1 } } }),
		event({ type: "content_block_start", index: 0, content_block: { type: "redacted_thinking", data: "SEALED" } }),
		event({ type: "content_block_stop", index: 0 }),
		event({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }),
		event({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "OK" } }),
		event({ type: "content_block_stop", index: 1 }),
		event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
		event({ type: "message_stop" }),
		{ type: "result", subtype: "success", is_error: false, result: "OK", usage: { input_tokens: 1, output_tokens: 2 } },
	]);
	const { message } = await run(s, { messages: [user("hi")] });
	assert.equal(message.stopReason, "stop", message.errorMessage);
	assert.deepEqual(message.content[0], { type: "thinking", thinking: "[Reasoning redacted]", thinkingSignature: "SEALED", redacted: true });
});

test("thinking off is passed on, except to models that always think", async (t) => {
	const s = setup(t);
	const ask = { messages: [user("hello")] };
	await run(s, ask);
	await run(s, ask, { reasoning: "high" });
	s.model = { ...s.model, thinkingLevelMap: { off: null } };
	await run(s, ask);
	const [off, high, always] = s.requests.map(({ request }) => request.options);
	assert.deepEqual(off.thinking, { type: "disabled" });
	assert.equal(high.thinking, undefined);
	assert.equal(high.effort, "high");
	assert.equal(high.extraArgs["thinking-display"], "summarized");
	assert.equal(always.thinking, undefined);
});

test("requests are not relabelled as CLI use", async (t) => {
	const s = setup(t, textFrames, { env: { CLAUDE_CODE_ENTRYPOINT: "cli" } });
	await run(s, { messages: [user("hello")] });
	assert.equal(s.requests[0].request.options.env.CLAUDE_CODE_ENTRYPOINT, undefined);
});
