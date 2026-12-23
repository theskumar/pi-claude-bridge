/** Native transcript provider for Durable hosts. No CLI extension or shared query state. */
import {
	createAssistantMessageEventStream, createProvider, getCurrentSystemMessage, getCurrentTools,
	getSystemMessageText, type AssistantMessage, type Message, type Model, type Provider,
	type SimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { getModels } from "@earendil-works/pi-ai/compat";
import { query, type EffortLevel } from "@anthropic-ai/claude-agent-sdk";
import { createSession, deleteSession, getSessionPath, repairToolPairing, type ImportAttachment } from "cc-session-io";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { CC_CHILD_ENV } from "./cc-child.ts";
import { canResumeInline, convertPiMessages } from "./convert.ts";
import { createToolServer } from "./mcp-server.ts";
import { applyLongContext, buildModels, claudeCodeModelId, type LongContextSettings } from "./models.ts";
import { updateUsage } from "./usage.ts";

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise((resolve, reject) => {
		const cancel = () => {
			signal.removeEventListener("abort", cancel);
			reject(signal.reason ?? new Error("Request aborted"));
		};
		if (signal.aborted) { cancel(); return; }
		signal.addEventListener("abort", cancel, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
	});
}

export const DURABLE_PROVIDER_ID = "claude-bridge-durable";
const SERVER = "custom-tools";
const PREFIX = `mcp__${SERVER}__`;
const CONTINUE = "Continue from the recorded conversation and tool results. Do not repeat completed tool calls.";

/**
 * The history as earlier generations sent it: each one that ended at tool results was asked with CONTINUE after
 * them. Without it, the request departs from what was cached and the whole conversation is written again.
 */
function withContinuations(messages: Message[]): Message[] {
	return messages.flatMap((message, index) =>
		message.role === "toolResult" && messages[index + 1]?.role === "assistant"
			? [message, { role: "user" as const, content: CONTINUE, timestamp: message.timestamp }]
			: [message]);
}

type ContextRecord = ImportAttachment["attachment"];
const CONTEXT_RECORDS = new Set(["environment", "model", "session_context", "date"]);

/**
 * The context records Claude Code wrote into a session: folder, model, account and date. An import without them gets
 * them announced after the newest message, under the conversation's only cache marker, where they move on every
 * generation and nothing before them is reused. Copied as written, since Claude Code announces any that differ again.
 */
function readContextRecords(path: string): ContextRecord[] | undefined {
	const latest = new Map<string, ContextRecord>();
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.includes('"attachment"')) continue;
		let attachment: ContextRecord | undefined;
		try { attachment = JSON.parse(line).attachment; } catch { continue; } // a line cut short by the kill
		if (attachment && CONTEXT_RECORDS.has(attachment.type)) latest.set(attachment.type, attachment);
	}
	return latest.size === CONTEXT_RECORDS.size ? [...latest.values()] : undefined;
}

/** How long an answer that calls tools waits for its billing report, which follows its end by about 40 ms. */
const BILLING_WAIT_MS = 1_000;

/** Whether a request was billed to usage credits: `overageInUse` alone says so when no plan limit was rejected. */
const usedCredits = (info: { isUsingOverage?: boolean; overageInUse?: boolean } | undefined) =>
	info?.isUsingOverage === true || info?.overageInUse === true;

export interface DurableProviderOptions {
	/** Required, explicit working directory. A resolver can select by host sessionId. Never calls chdir. */
	cwd: string | ((request: { sessionId?: string; context: TranscriptContext }) => string | Promise<string>);
	/** Claude authentication/config directory. Defaults to the SDK's normal directory. */
	claudeConfigDir?: string;
	pathToClaudeCodeExecutable?: string;
	/**
	 * Whether that executable can resume a session at its unanswered prompt, as the SDK's own can. Without it, every
	 * tool result is followed by a synthetic reply and the prompt cache is missed. Default: only the SDK's own.
	 */
	resumeInline?: boolean;
	/** Child-only environment. Security settings below cannot be overridden. */
	env?: Record<string, string | undefined>;
	longContext?: Partial<LongContextSettings>;
	/** Catalog override, useful for hosts restricting model choices. */
	models?: Model<string>[];
	/** SDK injection for contract tests. Not a tool execution callback. */
	query?: typeof query;
	/**
	 * Fail an answer that was billed to usage credits (Extra Usage) instead of the plan. That answer is already
	 * charged; failing it keeps the host from sending more. The error says "billing", which pi never retries.
	 */
	stopOnUsageCredits?: boolean;
	/** Whole-generation deadline, including SDK startup. Default 120 seconds. */
	timeoutMs?: number;
}

/**
 * Every call imports a fresh CC session, never resumes a previous generation, and never executes host tools.
 * The host commits returned toolCall blocks and supplies toolResult messages on its next generation.
 */
export function createDurableProvider(config: DurableProviderOptions): Provider {
	if (config.timeoutMs !== undefined && (!Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0 || config.timeoutMs > 2_147_483_647))
		throw new Error("timeoutMs must be a finite positive number");
	const longContext: LongContextSettings = { plan: "pro", longContextExtraUsage: false, ...config.longContext };
	const models = applyLongContext(buildModels(config.models ?? getModels("anthropic")), longContext)
		.map((model) => ({ ...model, api: DURABLE_PROVIDER_ID, provider: DURABLE_PROVIDER_ID, baseUrl: DURABLE_PROVIDER_ID }));
	const queryImpl = config.query ?? query;
	/** Context records by folder, account directory, model and day, learned from the first generation of each. */
	const contextRecords = new Map<string, ContextRecord[]>();

	const streamSimple = (model: Model<string>, context: TranscriptContext, options: SimpleStreamOptions = {}) => {
		const stream = createAssistantMessageEventStream();
		const output: AssistantMessage = {
			role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
			stopReason: "pending", timestamp: Date.now(),
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
		void (async () => {
			const abort = new AbortController();
			const cancel = () => abort.abort(options.signal?.reason);
			options.signal?.addEventListener("abort", cancel, { once: true });
			if (options.signal?.aborted) cancel();
			const timeout = options.timeoutMs ?? config.timeoutMs ?? 120_000;
			let timedOut = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			let session: ReturnType<typeof createSession> | undefined;
			let active: ReturnType<typeof query> | undefined;
			let server: ReturnType<typeof createToolServer> | undefined;
			let failure: unknown;
			let claudeDir: string | undefined;
			let projectPath = "";
			let recordsKey = "";
			/** The session to read the context records from: Claude Code keeps its file until they are read. */
			let learning: string | undefined;
			try {
				abort.signal.throwIfAborted();
				if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 2_147_483_647) throw new Error("timeoutMs must be between 0 and 2147483647 milliseconds (exclusive of 0)");
				timer = setTimeout(() => { timedOut = true; abort.abort(new Error("Generation timed out")); }, timeout);
				if (options.transport && options.transport !== "auto" && options.transport !== "sse") throw new Error(`Unsupported transport: ${options.transport}`);
				if (options.samplingParams) throw new Error("samplingParams are not supported by the Claude SDK provider");
				if (options.deferred) throw new Error("Deferred generation is not supported by claude-bridge-durable");
				if (options.fetch || options.onPayload || options.onResponse || options.headers || options.temperature !== undefined)
					throw new Error("Custom HTTP transport, payload callbacks, headers and temperature are not supported by the Claude SDK provider");
				if (options.maxTokens !== undefined) output.diagnostics = [{
					type: "unsupported_option", timestamp: Date.now(),
					details: { option: "maxTokens", requested: options.maxTokens, message: "Claude Agent SDK does not expose an output token limit; this limit is not enforced" },
				}];
				const cwd = realpathSync(typeof config.cwd === "function"
					? await withAbort(Promise.resolve(config.cwd({ sessionId: options.sessionId, context })), abort.signal) : config.cwd);
				abort.signal.throwIfAborted();
				const tools = getCurrentTools(context.messages);
				const bySdkName = new Map<string, string>();
				const toSdk = new Map<string, string>();
				for (const tool of tools) {
					if (!/^[a-zA-Z0-9_-]+$/.test(tool.name)) throw new Error(`Unsupported MCP tool name: ${tool.name}`);
					if (bySdkName.has(PREFIX + tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
					bySdkName.set(PREFIX + tool.name, tool.name);
					toSdk.set(tool.name, PREFIX + tool.name);
				}
				// The MCP endpoint advertises schemas only. No handler returns a result or runs a tool.
				// Abort releases outstanding calls after the response's message_stop barrier.
				server = createToolServer(SERVER, tools.map((tool) => ({
					name: tool.name, description: tool.description, inputSchema: tool.parameters,
					handler: () => new Promise((resolve) => {
						const release = () => resolve({ toolCallId: "", content: [{ type: "text", text: "Host owns tool execution" }], isError: true });
						if (abort.signal.aborted) release();
						else abort.signal.addEventListener("abort", release, { once: true });
					}),
				})));
				const messages = context.messages.filter((message) => message.role !== "system");
				// Keep the last user input out of the imported history so it is sent exactly once.
				const last = messages.at(-1);
				const history = last?.role === "user" ? messages.slice(0, -1) : messages;
				const converted = convertPiMessages(withContinuations(history as Message[]), toSdk).anthropicMessages;
				const cliModel = claudeCodeModelId(model, longContext);
				const prompt = last?.role === "user"
					? convertPiMessages([last], toSdk).anthropicMessages[0].content
					: CONTINUE;
				const imported = repairToolPairing(converted);
				// A stdin prompt after a user or tool-result record makes Claude Code insert a synthetic
				// "No response requested." reply. Write the prompt into the import and resume it instead (#274).
				// An alternate binary keeps the stdin path unless `resumeInline` says it supports this contract.
				const inline = (config.resumeInline ?? !config.pathToClaudeCodeExecutable) && imported.at(-1)?.role === "user" && canResumeInline(prompt as any);
				const childEnv: Record<string, string | undefined> = {
					...process.env, ...config.env, ...options.env,
					...(config.claudeConfigDir ? { CLAUDE_CONFIG_DIR: config.claudeConfigDir } : {}),
					...CC_CHILD_ENV,
					// Not relabelled as CLI use here: unset, the SDK stamps its own entrypoint.
					CLAUDE_CODE_ENTRYPOINT: undefined,
					CLAUDE_CODE_RESUME_PROMPT: undefined,
					// The note describes this process's folder, not the host's. Newer versions also say in it, on an
					// inline resume, that there are no tools: false, and it moves on every generation, missing the cache.
					CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO: "1",
					CLAUDE_CODE_RESUME_INTERRUPTED_TURN: inline ? "1" : undefined,
					...(inline ? { CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS: "0" } : {}),
				};
				claudeDir = childEnv.CLAUDE_CONFIG_DIR;
				projectPath = cwd;
				recordsKey = JSON.stringify([cwd, claudeDir, cliModel, new Date().toDateString()]);
				const known = contextRecords.get(recordsKey);
				if (!known && !config.query) learning = randomUUID();
				if (imported.length) {
					session = createSession({ projectPath: cwd, claudeDir, model: cliModel, ...(learning ? { sessionId: learning } : {}) });
					const first = imported.findIndex((message) => message.role === "user");
					session.importMessages(imported, first < 0 || !known ? undefined : {
						attachments: known.map((attachment) => ({ afterIndex: first, attachment })),
					});
					if (inline) session.addUserMessage(prompt as any);
					session.save();
				}
				async function* input() {
					if (inline) {
						// Nothing to send, but ending the input would close the channel that serves the tools.
						await new Promise<void>((resolve) => {
							if (abort.signal.aborted) resolve();
							else abort.signal.addEventListener("abort", () => resolve(), { once: true });
						});
						return;
					}
					yield { type: "user" as const, message: { role: "user" as const, content: prompt as any }, parent_tool_use_id: null, session_id: "" };
				}
				const levels: Record<string, EffortLevel> = { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
				const override = options.reasoning ? model.thinkingLevelMap?.[options.reasoning] : undefined;
				const mapped = options.reasoning && (override === undefined ? levels[options.reasoning] : override);
				const system = getCurrentSystemMessage(context.messages);
				const effort = mapped && ["low", "medium", "high", "xhigh", "max"].includes(mapped) ? mapped as EffortLevel : undefined;
				// Pi sends no level when thinking is off, and Claude Code would then apply its own default (on).
				const disableThinking = !options.reasoning && model.reasoning && (model.thinkingLevelMap as Record<string, string | null> | undefined)?.off !== null;
				active = queryImpl({ prompt: input(), options: {
					cwd, env: childEnv, model: cliModel, tools: [], mcpServers: { [SERVER]: server },
					permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true,
					abortController: abort, includePartialMessages: true, persistSession: learning !== undefined, maxTurns: 1,
					settingSources: [], settings: { disableAllHooks: true, autoMemoryEnabled: false, claudeMdExcludes: ["**/CLAUDE.md", "**/AGENTS.md", "**/.claude/rules/**"], includeGitInstructions: false },
					systemPrompt: (system && getSystemMessageText(system)) || "You are a helpful assistant. Use only the supplied tools.",
					extraArgs: {
						"strict-mcp-config": null,
						// An inline resume must not reach the API before the tools are registered (#306).
						...(inline ? { "await-initialize": null } : {}),
						// Newer models omit thinking text unless asked for it.
						...(effort ? { "thinking-display": "summarized" } : {}),
					},
					...(effort ? { effort } : {}),
					...(disableThinking ? { thinking: { type: "disabled" as const } } : {}),
					...(session ? { resume: session.sessionId } : learning ? { sessionId: learning } : {}),
					...(config.pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable: config.pathToClaudeCodeExecutable } : {}),
				} });
				stream.push({ type: "start", partial: output });
				let sawStreaming = false;
				let completed = false;
				/** Only a subscription login reports how a request was billed. */
				let subscription = false;
				let billed = false;
				const checkBilling = (frame: any) => {
					if (frame?.type !== "rate_limit_event") return;
					billed = true;
					if (config.stopOnUsageCredits && usedCredits(frame.rate_limit_info))
						throw new Error("Claude Code billing: this answer was charged to usage credits (Extra Usage) instead of your plan, so the session stopped. To rule charges out, turn usage credits off at claude.ai/settings/usage.");
				};
				const json = new Map<number, string>();
				const iterator = active[Symbol.asyncIterator]();
				while (true) {
					const next = await withAbort(iterator.next(), abort.signal);
					if (next.done || !next.value) break;
					const frame = next.value;
					abort.signal.throwIfAborted();
					if (options.onProviderStreamEvent) await withAbort(Promise.resolve(options.onProviderStreamEvent(frame, model)), abort.signal);
					checkBilling(frame);
					if (frame.type === "system" && frame.subtype === "init") subscription = frame.apiKeySource === "none";
					if (frame.type === "stream_event") {
						sawStreaming = true;
						const event = frame.event;
						if (event.type === "message_start") {
							output.responseId = event.message.id;
							output.responseModel = event.message.model;
							updateUsage(output, event.message.usage, model);
						} else if (event.type === "content_block_start") {
							const block = event.content_block;
							if (block.type === "text") {
								output.content[event.index] = { type: "text", text: block.text };
								stream.push({ type: "text_start", contentIndex: event.index, partial: output });
							} else if (block.type === "thinking") {
								output.content[event.index] = { type: "thinking", thinking: block.thinking, thinkingSignature: block.signature };
								stream.push({ type: "thinking_start", contentIndex: event.index, partial: output });
							} else if (block.type === "redacted_thinking") {
								output.content[event.index] = { type: "thinking", thinking: "[Reasoning redacted]", thinkingSignature: block.data, redacted: true };
								stream.push({ type: "thinking_start", contentIndex: event.index, partial: output });
							} else if (block.type === "tool_use") {
								const name = bySdkName.get(block.name);
								if (!name) throw new Error(`Claude requested an unserved tool: ${block.name}`);
								output.content[event.index] = { type: "toolCall", id: block.id, name, arguments: block.input as any };
								json.set(event.index, "");
								stream.push({ type: "toolcall_start", contentIndex: event.index, partial: output });
							} else throw new Error(`Unsupported Claude response block: ${block.type}`);
						} else if (event.type === "content_block_delta") {
							const block = output.content[event.index];
							const delta = event.delta;
							if (delta.type === "text_delta" && block?.type === "text") {
								block.text += delta.text;
								stream.push({ type: "text_delta", contentIndex: event.index, delta: delta.text, partial: output });
							} else if (delta.type === "thinking_delta" && block?.type === "thinking") {
								block.thinking += delta.thinking;
								stream.push({ type: "thinking_delta", contentIndex: event.index, delta: delta.thinking, partial: output });
							} else if (delta.type === "signature_delta" && block?.type === "thinking") block.thinkingSignature = (block.thinkingSignature ?? "") + delta.signature;
							else if (delta.type === "input_json_delta" && block?.type === "toolCall") {
								json.set(event.index, (json.get(event.index) ?? "") + delta.partial_json);
								stream.push({ type: "toolcall_delta", contentIndex: event.index, delta: delta.partial_json, partial: output });
							}
						} else if (event.type === "content_block_stop") {
							const block = output.content[event.index];
							if (block?.type === "toolCall") {
								if (json.get(event.index)) block.arguments = JSON.parse(json.get(event.index)!);
								stream.push({ type: "toolcall_end", contentIndex: event.index, toolCall: block, partial: output });
							} else if (block?.type === "text") stream.push({ type: "text_end", contentIndex: event.index, content: block.text, partial: output });
							else if (block?.type === "thinking") stream.push({ type: "thinking_end", contentIndex: event.index, content: block.thinking, partial: output });
						} else if (event.type === "message_delta") {
							updateUsage(output, event.usage, model);
							output.rawStopReason = event.delta.stop_reason ?? undefined;
						} else if (event.type === "message_stop") {
							completed = true;
							if (output.content.some((block) => block.type === "toolCall")) {
								output.stopReason = "toolUse";
								// The full parallel-call response is captured. The handlers hold CC until the abort, so
								// waiting for the billing report never lets it execute the round.
								const until = Date.now() + BILLING_WAIT_MS;
								while (config.stopOnUsageCredits && subscription && !billed && Date.now() < until) {
									let wait: ReturnType<typeof setTimeout> | undefined;
									const late = await withAbort(Promise.race([
										iterator.next(),
										new Promise<undefined>((resolve) => { wait = setTimeout(() => resolve(undefined), until - Date.now()); }),
									]).finally(() => clearTimeout(wait)), abort.signal);
									if (!late || late.done) break;
									checkBilling(late.value);
								}
								break;
							}
						}
					} else if (frame.type === "assistant" && !sawStreaming) {
						// Fail closed on tool calls if the SDK stops providing a complete-response barrier.
						if (frame.message.content.some((block) => block.type === "tool_use")) throw new Error("SDK omitted partial events for a tool response; cannot safely capture the complete round");
						for (const block of frame.message.content) {
							if (block.type === "text") output.content.push({ type: "text", text: block.text });
							else if (block.type === "thinking") output.content.push({ type: "thinking", thinking: block.thinking, thinkingSignature: block.signature });
							else if (block.type === "redacted_thinking") output.content.push({ type: "thinking", thinking: "[Reasoning redacted]", thinkingSignature: block.data, redacted: true });
						}
						updateUsage(output, frame.message.usage, model);
						completed = true;
					} else if (frame.type === "result") {
						if (frame.subtype !== "success" || frame.is_error) throw new Error(frame.subtype === "success" ? frame.result : frame.errors.join("; "));
						updateUsage(output, frame.usage, model);
						output.stopReason = output.rawStopReason === "max_tokens" ? "length" : "stop";
						break;
					}
				}
				if (!completed || output.stopReason === "pending") throw new Error("Claude SDK ended without a complete response");
			} catch (error) { failure = error; }
			finally {
				// Kill the SDK before releasing blocked handlers, then delete only this generation's import.
				try { active?.close(); } catch (error) { failure ??= error; }
				abort.abort();
				try { if (active?.[Symbol.asyncDispose]) await active[Symbol.asyncDispose](); } catch (error) { failure ??= error; }
				try { await server?.instance.close(); } catch (error) { failure ??= error; }
				if (learning && !failure) try {
					const records = readContextRecords(getSessionPath(learning, projectPath, claudeDir));
					if (records) contextRecords.set(recordsKey, records);
				} catch { /* unread: the next generation tries again, at the cost of its cache */ }
				const imported = session?.sessionId ?? learning;
				try { if (imported) deleteSession(imported, projectPath, claudeDir); } catch (error) { failure ??= error; }
				clearTimeout(timer);
				options.signal?.removeEventListener("abort", cancel);
			}
			if (failure || options.signal?.aborted || timedOut) {
				output.stopReason = options.signal?.aborted ? "aborted" : "error";
				output.errorMessage = timedOut ? `Generation timed out after ${timeout}ms` : failure instanceof Error ? failure.message : String(failure ?? "Request aborted");
				stream.push({ type: "error", reason: output.stopReason, error: output });
			} else stream.push({ type: "done", reason: output.stopReason as "stop" | "length" | "toolUse", message: output });
			stream.end(output);
		})();
		return stream;
	};
	return createProvider({
		id: DURABLE_PROVIDER_ID, name: "Claude Code (Durable)", models,
		// Auth remains owned by Claude Code. Availability is not proof of a working subscription.
		auth: { apiKey: { name: "Claude Code local credentials", resolve: async () => ({ auth: {} }) } },
		api: { stream: streamSimple, streamSimple },
	});
}

/** Register with Pocket's ModelRuntime or a generic pi-ai MutableModels collection. */
export function registerDurableProvider(
	models: { registerNativeProvider(provider: Provider): void } | { setProvider(provider: Provider): void },
	options: DurableProviderOptions,
): Provider {
	const provider = createDurableProvider(options);
	if ("registerNativeProvider" in models) models.registerNativeProvider(provider);
	else models.setProvider(provider);
	return provider;
}
