// Cross-version contract test against a local Pocket checkout. Never edits or starts Pocket.
// PI_POCKET_SOURCE=/path/to/pi-pocket node --test tests/unit-durable-pocket.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { openSession } from "cc-session-io";
import { registerDurableProvider, DURABLE_PROVIDER_ID } from "../src/durable.ts";

const pocket = process.env.PI_POCKET_SOURCE;
test("Pocket 1.0.2 ModelRuntime + Durable Harness executes host tools and rebuilds after reopen", { skip: !pocket, timeout: 30_000 }, async () => {
	const root = mkdtempSync(join(tmpdir(), "bridge-pocket-contract-"));
	const oldAgent = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	mkdirSync(process.env.PI_CODING_AGENT_DIR);
	const load = (pkg, file) => import(pathToFileURL(resolve(pocket, "node_modules/@earendil-works", pkg, "dist", file)).href);
	let harness;
	try {
		const [{ ModelRuntime }, { Harness, createRegistry, defineExtension, defineTool, section }, { BACKGROUND_CONTEXT }, { Type }] = await Promise.all([
			load("pi-coding-agent", "index.js"), load("pi-durable", "index.js"),
			load("chord", "context/index.js"), load("pi-ai", "index.js"),
		]);
		const fixture = (name) => readFileSync(new URL(`./fixtures/sdk-streams/${name}.jsonl`, import.meta.url), "utf8").trim().split("\n").map(JSON.parse);
		const requests = [];
		let hostExecutions = 0;
		const register = async () => {
			const models = await ModelRuntime.create();
			registerDurableProvider(models, { cwd: root, claudeConfigDir: join(root, "claude"), query(request) {
				const call = { closed: false, sessionId: request.options.resume, system: request.options.systemPrompt };
				requests.push(call);
				return {
					close() { call.closed = true; },
					async *[Symbol.asyncIterator]() {
						for await (const _ of request.prompt) { /* consume SDK input */ }
						if (request.options.resume) call.history = openSession({ sessionId: request.options.resume, projectPath: root, claudeDir: join(root, "claude") }).messages;
						yield* fixture(requests.length === 1 ? "parallel-tools" : "text");
					},
				};
			} });
			// Native registration starts an async availability pass. Finish it before selecting a model.
			await models.refresh({ allowNetwork: false });
			await models.getAvailable();
			assert.equal(models.getProvider(DURABLE_PROVIDER_ID)?.id, DURABLE_PROVIDER_ID);
			assert.ok(models.getAvailableSnapshot().some((m) => m.provider === DURABLE_PROVIDER_ID));
			return models;
		};
		const registry = createRegistry();
		registry.install(defineExtension({ name: "host", sections: [section("preamble", () => "HOST PROMPT")], tools: [defineTool({
			name: "read", description: "Host read", parameters: Type.Object({ path: Type.String() }), replay: "safe",
			execute: async (args) => {
				assert.equal(requests[0].closed, true, "SDK query must close before a host tool runs");
				hostExecutions++;
				return { content: [{ type: "text", text: `HOST RESULT ${args.path}` }] };
			},
		})] }));
		const { openNodeSqliteStorage } = await load("pi-durable", "storage/sqlite/node.js");
		const database = join(root, "harness.sqlite");
		harness = await Harness.open(await openNodeSqliteStorage(database), { models: await register(), registry }, BACKGROUND_CONTEXT);
		const conversation = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: DURABLE_PROVIDER_ID, modelId: "claude-sonnet-4-6" }, thinkingLevel: "off", compaction: { enabled: false } } });
		const submission = await conversation.submit({ type: "input", content: "Read three files" }, BACKGROUND_CONTEXT);
		const settled = await submission.wait(BACKGROUND_CONTEXT);
		assert.equal(settled.status, "done");
		assert.equal(hostExecutions, 3);
		assert.equal(requests.length, 2);
		assert.match(requests[0].system, /HOST PROMPT/);
		const replay = JSON.stringify(requests[1].history);
		assert.equal((replay.match(/HOST RESULT/g) ?? []).length, 3);
		assert.match(replay, /mcp__custom-tools__read/);
		assert.ok(requests[1].sessionId);
		await harness.close(BACKGROUND_CONTEXT);
		harness = await Harness.open(await openNodeSqliteStorage(database), { models: await register(), registry }, BACKGROUND_CONTEXT);
		const resumed = await harness.root(BACKGROUND_CONTEXT);
		assert.equal((await (await resumed.submit({ type: "input", content: "Continue after restart" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT)).status, "done");
		assert.notEqual(requests[2].sessionId, requests[1].sessionId);
		assert.match(JSON.stringify(requests[2].history), /HOST RESULT/);
		assert.equal(hostExecutions, 3);
	} finally {
		if (harness) {
			const { BACKGROUND_CONTEXT } = await load("chord", "context/index.js");
			await harness.close(BACKGROUND_CONTEXT);
		}
		if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = oldAgent;
		rmSync(root, { recursive: true, force: true });
	}
});
