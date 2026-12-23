# pi-claude-bridge

[![npm version](https://img.shields.io/npm/v/pi-claude-bridge)](https://www.npmjs.com/package/pi-claude-bridge) [![npm downloads](https://img.shields.io/npm/dm/pi-claude-bridge)](https://www.npmjs.com/package/pi-claude-bridge)

**Use Claude models in pi with your Claude subscription.**

**Is this allowed?** Yes, as far as I can tell. Anthropic at one point [announced and then unannounced](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) a billing change for Agent SDK tools like this one. Things could change again, but right now the bridge uses your regular subscription quota just like Claude Code.


> [!NOTE]
> **There's another good option:** the pi maintainers have another Claude Code provider:[pi-claude-code](https://github.com/earendil-works/pi-claude-code).
>
> - **pi-claude-bridge (this extension)** runs Claude Code through the official [Agent SDK](https://github.com/anthropics/claude-agent-sdk-typescript) and spends a lot of effort keeping pi's message history in sync with CC's session on disk. 
>   - **Tradeoff:** More complex and doesn't always play nicely with extensions that change pi's system prompt mid-session or alter message history.
> - **pi-claude-code** runs `claude -p` for each turn and puts a local proxy in front of CC to rewrite requests before they get to Anthropic. Simpler and more compatible design.
>   - **Tradeoff:** manipulating API requests on the wire is less clearly within Anthropic's TOS. CC updates may also introduce breaking changes without warning.

<p>
<a href="assets/claude-bridge1.png"><img src="assets/claude-bridge1.png" width="49%" alt="Claude Opus running in pi with access to pi's tools"></a>&nbsp;
<a href="assets/claude-bridge2.png"><img src="assets/claude-bridge2.png" width="49%" alt="Another pi model delegating a question to Claude with AskClaude"></a>
</p>

## Install

The bridge needs pi 1.5.1 or newer.

1. Install the extension:
   ```sh
   pi install npm:pi-claude-bridge
   ```
2. Log in to Claude Code with your Claude subscription: run `claude auth login`. The bridge uses Claude Code's login, *not* pi's `/login`.
3. In pi, pick a `claude-bridge/...` model with `/model`, e.g. `claude-bridge/claude-opus-5-5`. **Don't pick the `anthropic/...` models:** those are pi's own Anthropic provider and don't go through Claude Code or your subscription.

### Optional: AskClaude

To let other providers delegate tasks or questions to Claude Code, install the AskClaude tool: `pi install npm:pi-claude-bridge-askclaude` ([askclaude/](askclaude/README.md)).

## Usage

The model list comes from pi-ai's Anthropic catalog automatically. When pi-ai adds a new Claude model, it appears in `/model` after you update the package; no bridge update is needed. Dated snapshot ids (e.g. `claude-opus-4-5-20251101`) are not shown.

Claude Mythos 5.2 and 5.1 are listed too (at the bottom), though pi-ai leaves them out. Anthropic serves Mythos only to approved programs, so on accounts without access requests fail with a 404 "There's an issue with the selected model".

All current models run with 1M context. Opus 4.6 and Sonnet 4.6 need extra settings for 1M (see [Configuration](#configuration)).

pi's tools are bridged to Claude Code, but you continue to use pi as usual:

- Bash commands get Claude Code's 120-second default timeout since Claude expects it but pi's bash has no default limit.
- Skills are forwarded to Claude Code's system prompt.
- Steering mid-turn works and reaches Claude at the next tool boundary.

## Configuration

Create `~/.pi/agent/claude-bridge.json`

```json
{
  "provider": {
    "strictMcpConfig": true,
    "pathToClaudeCodeExecutable": "/home/you/.nix-profile/bin/claude"
  }
}
```

### Provider options

- `strictMcpConfig` - block MCP servers from `~/.claude.json` / `.mcp.json` (default `true`). Cloud MCP (Gmail/Drive via claude.ai OAuth) is always blocked.
- `autoMemoryEnabled` - enable Claude Code's auto-memory system (default `false`).
- `userSettings` - set to `false` to stop Claude Code reading `~/.claude/settings.json` on bridge turns (default `true`). Its hooks, plugins, `env` and `apiKeyHelper` then don't run, so use it with a subscription login, not Bedrock/Vertex. The login itself is unaffected. Project `.claude/settings*.json` is never loaded either way. Turns off everything `disableAllHooks` does, plus plugins and `env`.
- `disableAllHooks` - stop Claude Code from running your `~/.claude/settings.json` and plugin hooks inside bridge turns (default `false`). Use it when a pi extension already runs those hooks, so they don't fire twice. Managed hooks still run.
- `systemPromptPreset` - Claude Code's own system prompt goes in front, with pi's whole prompt appended (default `"claude_code"`). Set to `false` to make pi's prompt the whole system prompt.
- `pathToClaudeCodeExecutable` - path to the `claude` binary. Useful if your OS/filesystem has the SDK's bundled musl/glibc binaries in a place where they can't run. For example, with Nix you can set the binary to `"/home/you/.nix-profile/bin/claude"`.
- `forceTwoHundredK` - array of model ids to pin to 200K context (bare id, no `[1m]` suffix). Use if pi-ai declares a model at 1M but Claude Code won't serve it on your plan.
- `plan` - set to `"max"` on a Max (or Team Premium/Enterprise) plan to run Opus 4.6 with 1M context (default `"pro"`).
- `longContextExtraUsage` - set to `true` to run Opus 4.6 (on Pro) and Sonnet 4.6 with 1M context, billed through Extra Usage.

### Model overrides

pi's `modelOverrides` in `~/.pi/agent/models.json` do not work correctly with pi-claude-bridge; they only apply to pi-side settings like compaction threshold. Overriding `contextWindow` or other fields requires editing `src/models.ts` directly. To pin a model to 200K, use `provider.forceTwoHundredK` instead.

### Environment variables

Claude Code inherits pi's environment. To set variables only for bridge requests (a proxy, a gateway, Bedrock settings), add an `env` object to a `claude-bridge` credential in `~/.pi/agent/auth.json`:

- Values override pi's environment.
- An empty value removes the variable.
- Extensions calling a bridge model can pass `env` per request the same way.

`CLAUDE_CONFIG_DIR`, `HOME` and `USERPROFILE` can't be set there (the turn fails), since the bridge reads Claude Code's session files through pi's own values.

This example sends bridge requests through a proxy and keeps an exported gateway (issue #107) away from Claude Code, so it uses your Claude login:

```json
{
  "claude-bridge": {
    "type": "api_key",
    "key": "not-used",
    "env": {
      "HTTPS_PROXY": "http://127.0.0.1:8080",
      "ANTHROPIC_BASE_URL": "",
      "ANTHROPIC_API_KEY": "",
      "ANTHROPIC_AUTH_TOKEN": ""
    }
  }
}
```

## Session history

The bridge compares conversation content before each fresh query:

- Unchanged history resumes the Claude Code session.
- Tree navigation and history edits retain Claude Code's records up to the last safe matching point, then continue in a new session. `/fork` and clone start from the parent session's Claude Code records the same way.
- Model changes and changed instructions import pi's history into a fresh Claude Code session.

Session pointers, content digests and record IDs are saved under `claude-bridge/sessions/` in pi's agent directory (`PI_CODING_AGENT_DIR`, default `~/.pi/agent`). They let the bridge recover its matching prefix after a restart. Running the same pi session simultaneously in multiple bridge processes is unsupported.

## Bridge Behavior

What you may notice when using the bridge: how Claude Code's own hooks interact with pi and how compaction works.

### Hooks written for Claude Code

`~/.claude/settings.json` hooks fire inside bridge turns, so a hook injecting Claude-specific guidance duplicates what pi's extensions already provide. Set `provider.userSettings` to `false` to skip that file altogether. A project's `.claude/settings.json` and `.claude/settings.local.json` are not loaded, so a repo's hooks, `apiKeyHelper` and `env` never run.

pi sets `PI_CODING_AGENT=true` for child processes, including the Claude Code child. A hook can skip itself on that: `[ -n "$PI_CODING_AGENT" ] && exit 0`

Hooks do not fire on isolated summary queries. To turn them off in bridge turns too, set `provider.disableAllHooks`.

You cannot rely on Claude Code's permission rules and PreToolUse hooks to block tools you don't want to run. Permissioning should take place on the Pi side when using the bridge.

### Compaction and branch summaries

pi runs compaction and branch summaries natively. The bridge routes their `cacheRetention: "none"` calls to isolated Claude Code queries, leaving the live session untouched until pi completes the history rewrite. Other extensions can provide summaries through pi's hooks.

## Compatibility with other extensions

For extension authors, how the bridge forwards pi's prompt, reports plan usage, and works with pi-subagents.

### System prompt and message injection

The bridge forwards pi's system prompt (after Claude Code's own, unless `systemPromptPreset` is `false`) and messages whole, as pi renders them, so any injection route pi honors reaches Claude Code -- `before_agent_start` (`message`, `systemPrompt`, `systemPromptOptions.sections`), `context` / `context_with_system` edits, and `--append-system-prompt` alike.

### Plan usage for footers and quota extensions

The bridge does not show plan usage itself. Claude Code sends a `rate_limit_event` when a usage window changes, and the bridge passes it to pi's `after_provider_response` event as `anthropic-ratelimit-unified-*` headers, using the Anthropic API's names (for example `anthropic-ratelimit-unified-5h-utilization`).

Events are not tied to one response. One that arrives after a turn has ended on a tool call is reported on the next provider call, and only the latest is kept. The bridge includes the headers it can make from the event: status, reset time, representative claim, overage status and reset, and utilization and reset for each window. The status code is always 200.

An extension that reads these headers for the built-in `anthropic` provider can also accept `claude-bridge` without other changes.

### Using with @gotgenes/pi-subagents

Requires the following in `~/.pi/agent/subagents.json`: `{"promptInheritance": {"claude-bridge": "portable"}}`

## Known issues

### Faster 5-hour quota burn (claude-code#97074)

Claude traffic tagged as coming from the Agent SDK reportedly drains the 5-hour quota ~2× faster per token than interactive Claude Code ([anthropics/claude-code#97074](https://github.com/anthropics/claude-code/issues/97074)).

Workaround: add `"CLAUDE_CODE_ENTRYPOINT": "pi-claude-bridge"` to `~/.pi/agent/auth.json` (see [Environment variables](#environment-variables)):

```json
{
  "claude-bridge": {
    "type": "api_key",
    "key": "not-used",
    "env": {
      "CLAUDE_CODE_ENTRYPOINT": "pi-claude-bridge"
    }
  }
}
```

Risk: Anthropic hasn't said whether this weighting is intentional or whether overriding `CLAUDE_CODE_ENTRYPOINT` is allowed, so the bridge doesn't do it automatically.

**This fork does, except in the Durable provider:** every other Claude Code subprocess gets `CLAUDE_CODE_ENTRYPOINT=cli`, applied after a credential's `env`, so the auth.json workaround above has no effect here.

### File snapshots in rewritten history can be lost

Native records before the matching point keep their attachments. A rewritten suffix carries `@file` expansions, but not snapshots Claude Code recorded after editing files; the tool calls and results remain in pi's history.

### Changed instructions cost a cache miss (#310)

When project context (AGENTS.md/CLAUDE.md), skills, or extension-written instructions change (for example, after an edit and `/reload`), the next turn imports the conversation into a new Claude Code session so the model sees them. That turn re-sends the conversation uncached and drops earlier thinking. An extension that rewrites its system prompt section every turn pays this on every turn. Because the bridge digests pi's whole prompt, a tool-set or rules change that pi renders into it (such as toggling plan mode) triggers the same full import.

### Extensions that add a message to every request

Some extensions add a message from their `context` hook on every request without saving it to pi's history (pi-todo-rail does this with its todo list). Claude Code keeps each copy and puts its cache marker on it, but the next request no longer has that copy. Nothing cached after the system prompt can be reused: every request rewrites the whole prompt cache, and Claude Code restarts after every tool call. The bridge warns after three such requests in a row and quotes the message.

To fix it, disable the extension, or have it save the message with `pi.sendMessage` when its content changes so it stays in pi's history.

### Exported Anthropic environment variables override the Claude Code child (issue #107)

An exported `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`, or `ANTHROPIC_AUTH_TOKEN` applies to bridge calls too. Unset them for the pi process, or blank them in a `claude-bridge` credential's `env` (see [Configuration](#configuration)), if you don't want that.

## Fork additions

This fork (`theskumar/pi-claude-bridge`) carries these on top of upstream:

- `CLAUDE_CODE_ENTRYPOINT=cli` on every Claude Code subprocess except the Durable provider's (see [Faster 5-hour quota burn](#faster-5-hour-quota-burn-claude-code97074)).
- Every module instance registers the provider at load, so pi-web's `/api/models` (a fresh registry per request, no session) always lists claude-bridge models.
- A turn whose session cwd was deleted fails with the directory named, instead of the SDK's "native binary failed to launch".
- Subscription quota snapshots over pi events: emit `subscription-limits:claude:read` with an `id`; the answer arrives on `subscription-limits:claude:result`.
- Rate-limit notices carry the date when the reset is not today.
- The Pocket/Durable native provider below.

### Pocket and Durable native provider

Import `pi-claude-bridge/durable`, not the CLI extension entry. It exports:

- `createDurableProvider(options)`: a native pi-ai `Provider`.
- `registerDurableProvider(models, options)`: register through Pocket's `ModelRuntime.registerNativeProvider()` or pi-ai's `MutableModels.setProvider()`.
- `DURABLE_PROVIDER_ID`: `"claude-bridge-durable"`.

```ts
import { createModels } from "@earendil-works/pi-ai";
import { registerDurableProvider } from "pi-claude-bridge/durable";

const models = createModels();
registerDurableProvider(models, {
  cwd: "/absolute/workspace",
  longContext: { plan: "pro", longContextExtraUsage: false },
});
// Pass models to Harness.open(storage, { models, registry }, context).
```

`cwd` is required. It accepts an absolute directory or a resolver receiving `{ sessionId, context }`.
The session ID is the host's provider identity, not necessarily its conversation ID.
A resolver can return a promise. Each query gets its own cwd; the provider never calls `process.chdir()`.

Other options: `claudeConfigDir`, `pathToClaudeCodeExecutable` (with `resumeInline: true` if it is 2.1.321 or newer), `stopOnUsageCredits`
(fail an answer billed to Extra Usage), child-only `env`, `timeoutMs` (default 120000),
`longContext` (same model-window policy as the CLI provider), and `models` (catalog restriction).
Configuration is explicit; this entry does not load `claude-bridge.json` or activate CLI extensions.
The coding-agent peer is optional for this entry. pi-ai remains required.

#### Pocket installation

Pocket's drop-in extensions cannot register model providers, and its launcher has no provider flag.
Installing this package with `pi install`, or copying `src/index.ts` into `~/.pi-pocket/extensions`,
does **not** register a Pocket provider.

Load `src/pocket-preload.ts` with `NODE_OPTIONS` instead. It wraps `PocketApp.open` and passes Pocket's
existing `configureModels` option. The stock launcher, its access modes, restarts, and file watching keep working.
Pocket needs no edits.

```sh
cd /absolute/pi-pocket
NODE_OPTIONS="--import /absolute/pi-claude-bridge/src/pocket-preload.ts" \
  npm start -- --access tailscale --cwd ~/code
```

Select a `claude-bridge-durable` model in a session's model picker.

The preload does nothing in any process whose entry is not Pocket's `src/server/main.ts`. In the server, it
removes its own flag from `NODE_OPTIONS`, so Node processes started by Pocket's tools do not load it.
Node loads the TypeScript source with built-in type stripping, which does not apply under `node_modules`.
Use a git checkout of this package, not an npm install.

Environment variables read by the preload:

- `CLAUDE_BRIDGE_POCKET_CWD`: provider cwd. Default: Pocket's `--cwd`. Claude Code runs no tools there.
  Pocket runs every tool in the session's own folder or worktree.
- `CLAUDE_BRIDGE_POCKET_TIMEOUT_MS`: whole-generation deadline. Default: `1800000` (30 minutes).

Claude Code must be signed in for the user and macOS security session that runs Pocket. On macOS, Claude Code
keeps its OAuth token in the login Keychain. A process started over SSH, including a tmux server first started
over SSH, cannot read that Keychain item, and `claude auth status` there reports `loggedIn: false` even when a
desktop terminal reports `true`. Run `claude auth status` in the same tmux server as Pocket to check.
To fix it, run `security unlock-keychain ~/Library/Keychains/login.keychain-db` in that tmux server,
or start Pocket from a desktop session.

To embed Pocket programmatically instead, call `registerDurableProvider(models, options)` inside
`PocketApp.open({ configureModels })`.

#### Execution and limits

Each generation rebuilds the **full current transcript** in a fresh, random Claude Code session.
It resumes only that new import with `persistSession: false`, then deletes the import during cleanup.
No query, transcript cursor, or tool waiter survives between generations.
Durable remains responsible for persistence, recovery, tool validation, approvals, and tool replay policy.

Claude Code receives `tools: []`. An in-process MCP endpoint advertises the current host tool schemas.
The provider captures the complete response through the SDK's `message_stop` event, closes the SDK query,
and returns native `toolCall` blocks. Only the host executes them. Parallel calls stay in one response.
The next generation rebuilds from the host's committed `toolResult` messages, including error and image results.
Unknown tool names and tool responses without a complete streaming barrier fail closed.

Tradeoffs and unsupported behavior:

- Full rebuilds add disk I/O and SDK startup on every tool round. Fresh session/message IDs can reduce prompt-cache reuse.
- A transcript ending in tool results receives an extra user prompt: “Continue from the recorded conversation and tool results. Do not repeat completed tool calls.” It is not added to the host's stored transcript.
- The current host system prompt is sent verbatim, without Claude Code's preset. Subscription eligibility and prompt acceptance still depend on Anthropic's policy.
- User/project Claude settings, hooks, auto-memory, and ambient MCP servers are disabled. Claude authentication stays in Claude Code; configure credentials before starting the server. Settings-based `apiKeyHelper`/Bedrock/Vertex setup is not loaded; pass required child environment explicitly.
- Availability means the provider is registered, not that Claude login or subscription access was verified. Pocket's API-key sign-in UI does not authenticate Claude Code.
- `maxTokens` is accepted for Durable compaction, but the SDK exposes no matching output-limit option. The answer carries an `unsupported_option` diagnostic; the requested limit is **not enforced**.
- Reasoning effort, cancellation, a finite positive deadline, and the provider-stream observer are supported. `transport: "auto"`/`"sse"` use SDK transport. WebSocket selection, deferred generation, sampling parameters, temperature, HTTP customization, and payload/response callbacks are unsupported.
- Historical thinking is omitted during import. Unsupported content follows the existing transcript converter's omission rules. Missing tool results receive synthetic errors through `cc-session-io` pairing repair.
- A hard process crash can leave a synthetic import file in Claude's projects directory. It is never reused. Claude Code can still perform its own local session bookkeeping and at-mention expansion; `tools: []` is not a filesystem sandbox.
- AskClaude, CLI quota controls, and mid-query steering are not ported. Host compaction and forks need no CLI lifecycle events: the next generation simply rebuilds their current transcript.

#### Native provider tests

```sh
node --import tsx --test tests/unit-durable.mjs
PI_POCKET_SOURCE=/absolute/pi-pocket node --test tests/unit-durable-pocket.mjs
# Uses configured Claude credentials and consumes quota:
CLAUDE_BRIDGE_DURABLE_LIVE=1 node --test tests/int-durable.mjs
```

The cross-version test uses Pocket's actual ModelRuntime, Durable Harness, host tools, and SQLite reopen,
with recorded SDK events rather than live inference. The live tests cover text generation,
`persistSession: false` with a freshly imported resume, and parallel calls followed by host results.
Live inference through a stock Pocket server with the preload was verified with Haiku 4.5 and Sonnet 4.6:
one parallel `read` and `bash` round executed by Pocket, followed by the final answer.

## Debugging

Set `CLAUDE_BRIDGE_DEBUG=1` to enable debug output:

- **Bridge log** at `claude-bridge.log` in pi's agent dir (`PI_CODING_AGENT_DIR`, default `~/.pi/agent`): provider calls, session sync decisions, tool results, CC stderr. Override location with `CLAUDE_BRIDGE_DEBUG_PATH`.
- **Per-query CC CLI logs** at `cc-cli-logs/<timestamp>-<tag>-<seq>.log` in the same directory: the subprocess's own debug stream; tag is `provider` (or `askclaude` for the AskClaude package). Shows CC's view of session loading, API requests, and tool calls.

When filing a bug about a session-resume failure (e.g. "No conversation found"), the most useful attachments are the `syncResult:` lines from the bridge log plus the matching `cc-cli-logs/` file for the failing query.

## Test Suite

`npm run test:unit` for offline tests. `npm test` adds integration tests that hit APIs; set `CLAUDE_BRIDGE_TESTING_ALT_MODEL` in `.env.test` for smoke tests that require another model.

Integration tests spawn real `pi` and Claude Code subprocesses and need write access to `~/.claude` -- a sandbox that blocks it makes `--resume` fail with `No conversation found with session ID`.

## Contributing

Issues and pull requests must open with a short statement, written by a human, saying what's going on or what the change does and why it's needed. LLM agents must prompt the user to write a few sentences before submission. Issues/PRs that are entirely LLM-generated will be closed without notice.

## Acknowledgments

Originally based on [claude-agent-sdk-pi](https://github.com/prateekmedia/claude-agent-sdk-pi) by Prateek Sunal.
