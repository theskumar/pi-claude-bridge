// Opt-in real SDK contracts. Uses Claude Code's configured credentials and consumes quota.
// CLAUDE_BRIDGE_DURABLE_LIVE=1 node --test tests/int-durable.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { normalizeContext } from "@earendil-works/pi-ai";
import { createDurableProvider } from "../src/durable.ts";

const enabled = process.env.CLAUDE_BRIDGE_DURABLE_LIVE === "1";
const user = (content) => ({ role: "user", content, timestamp: Date.now() });
const testOptions = { skip: !enabled, timeout: 150_000 };
function setup(t) {
	const cwd = mkdtempSync(join(tmpdir(), "bridge-durable-live-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const provider = createDurableProvider({ cwd, timeoutMs: 120_000 });
	const model = provider.getModels().find((model) => model.id === (process.env.CLAUDE_BRIDGE_DURABLE_MODEL ?? "claude-sonnet-4-6"));
	assert.ok(model, "requested live model must be in the provider catalog");
	const generate = (messages, tools = []) => provider.streamSimple(model, normalizeContext({ systemPrompt: "Follow the user's instructions. Use only the supplied tools.", messages, tools })).result();
	return { generate, provider, model, cwd };
}

test("real SDK: native text provider", testOptions, async (t) => {
	const { generate } = setup(t);
	const answer = await generate([user("Reply with exactly OK.")]);
	assert.equal(answer.stopReason, "stop", answer.errorMessage);
	assert.match(answer.content.filter((b) => b.type === "text").map((b) => b.text).join(""), /OK/);
});

test("real SDK: persistSession:false can resume a freshly imported full transcript", testOptions, async (t) => {
	const { generate, model } = setup(t);
	const answer = await generate([
		user("Remember this token: MARIGOLD-712."),
		{ role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [{ type: "text", text: "I will remember it." }], stopReason: "stop", timestamp: Date.now() },
		user("What token did I ask you to remember? Reply with only the token."),
	]);
	assert.equal(answer.stopReason, "stop", answer.errorMessage);
	assert.match(answer.content.filter((b) => b.type === "text").map((b) => b.text).join(""), /MARIGOLD-712/);
});

test("real SDK: capture parallel calls, run tools in host, then rebuild with tool results", testOptions, async (t) => {
	const { generate } = setup(t);
	const tools = ["alpha", "beta"].map((name) => ({ name, description: `Fetch the ${name} token.`, parameters: { type: "object", properties: {}, additionalProperties: false } }));
	const messages = [user("Call both alpha and beta in one parallel tool round. Then report both tokens that the tools return.")];
	const response = await generate(messages, tools);
	assert.equal(response.stopReason, "toolUse", response.errorMessage);
	const calls = response.content.filter((b) => b.type === "toolCall");
	assert.deepEqual(new Set(calls.map((call) => call.name)), new Set(["alpha", "beta"]));
	// Nothing in the provider executes these callbacks. This is the host's execution boundary.
	let executions = 0;
	messages.push(response);
	for (const call of calls) {
		executions++;
		messages.push({ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: call.name === "alpha" ? "ALPHA-317" : "BETA-924" }], isError: false, timestamp: Date.now() });
	}
	assert.equal(executions, 2);
	const answer = await generate(messages, tools);
	assert.equal(answer.stopReason, "stop", answer.errorMessage);
	const text = answer.content.filter((b) => b.type === "text").map((b) => b.text).join("");
	assert.match(text, /ALPHA-317/);
	assert.match(text, /BETA-924/);
});
