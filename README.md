# pi-claude-bridge

[![npm version](https://img.shields.io/npm/v/pi-claude-bridge)](https://www.npmjs.com/package/pi-claude-bridge)

Pi extension that integrates Claude Code via the [Agent SDK](https://github.com/anthropics/claude-agent-sdk-typescript). Originally based on [claude-agent-sdk-pi](https://github.com/prateekmedia/claude-agent-sdk-pi) by Prateek Sunal.

1. **Provider** — Use Opus/Sonnet/Haiku as models in pi, with all tool calls flowing through pi's TUI
2. **AskClaude tool** — Delegate tasks or questions to Claude Code when using another provider


**FYI:** Anthropic [announced and then unannounced](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) a change to how you would be billed for tools that use the Agent SDK like this one. It currently uses your regular subscription quota just like Claude Code.

<p>
<a href="assets/claude-bridge1.png"><img src="assets/claude-bridge1.png" width="49%"></a>&nbsp;
<a href="assets/claude-bridge2.png"><img src="assets/claude-bridge2.png" width="49%"></a>
</p>

## Install

1. Install the extension:
   ```
   pi install npm:pi-claude-bridge
   ```
2. Log in to Claude Code with your Claude subscription: run `claude` and type `/login`. The bridge uses Claude Code's login, not pi's `/login`.
3. In pi, pick a `claude-bridge/...` model with `/model`. (Do not use the `anthropic/...` models)

Requires pi 1.2.0 or newer to use all models (pi-ai 0.99.1 is the minimum). The CLI extension also needs pi-coding-agent, pi-tui, and TypeBox.
For Pocket or another Durable host, use the separate [native provider](#pocket-and-durable-native-provider).

## Provider

Use `/model` to select any Claude model in pi-ai's catalog, e.g. `claude-bridge/claude-fable-5-1`, `claude-bridge/claude-opus-5`, or `claude-bridge/claude-haiku-4-5`.

Behind the scenes, pi's tools are bridged to Claude Code but everything works like normal in pi. Bash commands get Claude Code's 120-second default timeout since pi's bash has none. Skills are forwarded to Claude Code's system prompt, and steering mid-turn reaches Claude at the next tool boundary.

The model list comes from pi-ai's Anthropic catalog automatically — when pi-ai adds a new Claude model, it appears in `/model` after updating the package, no bridge update needed. Dated snapshot ids (e.g. `claude-opus-4-5-20251101`) are not shown.

**1M Context:** Fable 5/5.1, Opus 5.5/5/4.8/4.7, and Sonnet 5.5/5 get 1M context. Opus 4.6 gets 1M only on a Max plan or with Extra Usage, and Sonnet 4.6 only with Extra Usage — set `provider.plan` and/or `provider.longContextExtraUsage` as described in [Configuration](#configuration).

## Pocket and Durable native provider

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

Other options: `claudeConfigDir`, `pathToClaudeCodeExecutable`, child-only `env`, `timeoutMs` (default 120000),
`longContext` (same model-window policy as the CLI provider), and `models` (catalog restriction).
Configuration is explicit; this entry does not load `claude-bridge.json` or activate CLI extensions.
The coding-agent, TUI, and TypeBox peers are optional for this entry. pi-ai remains required.

### Pocket installation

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

### Execution and limits

Each generation rebuilds the **full current transcript** in a fresh, random Claude Code session.
It resumes only that new import with `persistSession: false`, then deletes the import during cleanup.
No query, transcript cursor, prompt capture, or tool waiter survives between generations.
Durable remains responsible for persistence, recovery, tool validation, approvals, and tool replay policy.

Claude Code receives `tools: []`. An in-process MCP endpoint advertises the current host tool schemas.
The provider captures the complete response through the SDK's `message_stop` event, closes the SDK query,
and returns native `toolCall` blocks. Only the host executes them. Parallel calls stay in one response.
The next generation rebuilds from the host's committed `toolResult` messages, including error and image results.
Unknown tool names and tool responses without a complete streaming barrier fail closed.

Tradeoffs and unsupported behavior:

- Full rebuilds add disk I/O and SDK startup on every tool round. Fresh session/message IDs can reduce prompt-cache reuse.
- A transcript ending in tool results receives an extra user prompt: “Continue from the recorded conversation and tool results. Do not repeat completed tool calls.” It is not added to the host's stored transcript.
- The current host system prompt is sent verbatim, without the CLI prompt-capture projection or Claude Code preset. Subscription eligibility and prompt acceptance still depend on Anthropic's policy.
- User/project Claude settings, hooks, auto-memory, and ambient MCP servers are disabled. Claude authentication stays in Claude Code; configure credentials before starting the server. Settings-based `apiKeyHelper`/Bedrock/Vertex setup is not loaded; pass required child environment explicitly.
- Availability means the provider is registered, not that Claude login or subscription access was verified. Pocket's API-key sign-in UI does not authenticate Claude Code.
- `maxTokens` is accepted for Durable compaction, but the SDK exposes no matching output-limit option. The answer carries an `unsupported_option` diagnostic; the requested limit is **not enforced**.
- Reasoning effort, cancellation, a finite positive deadline, and the provider-stream observer are supported. `transport: "auto"`/`"sse"` use SDK transport. WebSocket selection, deferred generation, sampling parameters, temperature, HTTP customization, and payload/response callbacks are unsupported.
- Historical thinking is omitted during import. Unsupported content follows the existing transcript converter's omission rules. Missing tool results receive synthetic errors through `cc-session-io` pairing repair.
- A hard process crash can leave a synthetic import file in Claude's projects directory. It is never reused. Claude Code can still perform its own local session bookkeeping and at-mention expansion; `tools: []` is not a filesystem sandbox.
- AskClaude, CLI quota controls, and mid-query steering are not ported. Host compaction and forks need no CLI lifecycle events: the next generation simply rebuilds their current transcript.

### Native provider tests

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

## AskClaude Tool

**Deprecated:** AskClaude is an opt-in legacy tool and may be removed in a future release. You should set `askClaude.enabled` to `true` (see [Configuration](#configuration)) to use it. You can recreate similar functionality with one of the many Pi subagent extensions.

## Configuration

Config: `~/.pi/agent/claude-bridge.json` (global) or the project Pi config directory, usually `.pi/claude-bridge.json` (project; merged over global). `provider` settings are read only from the global file, so a cloned repo can't point the bridge at its own executable or turn on metered billing.

```json
{
  "askClaude": {
    "enabled": true,
    "allowFullMode": true,
    "defaultIsolated": false,
    "description": "Custom tool description override"
  },
  "provider": {
    "plan": "max",
    "longContextExtraUsage": false,
    "systemPromptMode": "append",
    "strictMcpConfig": true,
    "pathToClaudeCodeExecutable": "/home/you/.nix-profile/bin/claude"
  }
}
```

`askClaude`:
- `enabled` — register the AskClaude tool (default `false`). If it's unset, the startup notice below points this out once.
- `name` — override the tool's pi-side name (default `"AskClaude"`)
- `label` — override the TUI label (default `"Ask Claude Code"`)
- `description` — override the tool description. Default when `allowFullMode: true`: *"Delegate to Claude Code for a second opinion or analysis (code review, architecture questions, debugging theories), or to autonomously handle a task. Defaults to read-only mode — use full mode when the user wants to delegate a task that requires changes. Prefer to handle straightforward tasks yourself."*
- `defaultMode` — `"read"` (default), `"none"`, or `"full"`
- `defaultIsolated` — start each call in a fresh session (default `false`)
- `allowFullMode` — allow `mode: "full"`; set `false` to lock it out
- `appendSkills` — forward pi's skills block into the system prompt (default `true`)

`provider`:
- `plan` (default `"pro"`) — set to `"max"` if you have a Max (or Team Premium/Enterprise) Anthropic plan. This enables Opus with 1M context.
- `longContextExtraUsage` — set to `true` to enable 1M context models even if they cost money through Extra Usage on your plan. It enables Sonnet 4.6 with 1M on every plan and Opus 4.6 with 1M on Pro.
- `forceTwoHundredK` — array of model ids to pin to 200K context (bare id, no `[1m]` suffix). Use if pi-ai declares a model at 1M but Claude Code won't serve it on your plan.
- `systemPromptMode` — how pi's prompt content reaches Claude Code:
  - `"append"` (default) — Claude Code's own preset, with pi's context files, skills, and `SYSTEM.md`/`APPEND_SYSTEM.md` instructions appended.
  - `"replace"` — pi's content is sent as the entire system prompt and Claude Code's preset is never sent. Cuts a large, fixed block of tokens from every turn, and is worth trying if you hit intermittent `400`/"out of extra usage" rejections, which are decided by system-prompt content (see `diag/EXTRA-USAGE-400.md`). The trade-off is real: the preset carries Claude Code's own output, tool, and refusal conventions, so responses change in style and sometimes in quality. With `--no-context-files --no-skills` and no `SYSTEM.md` there is nothing left to send, and the turn runs with no system prompt at all.
  - `false` — Claude Code's preset alone; pi's content is not forwarded.

  On the AskClaude path, `false` still suppresses pi's content, but `"replace"` is treated as `"append"`: AskClaude runs Claude Code's own tools, so its preset is load-bearing there in a way it isn't for the provider path, where pi executes every tool.
- `strictMcpConfig` — block MCP servers from `~/.claude.json` / `.mcp.json` (default `true`). Cloud MCP (Gmail/Drive via claude.ai OAuth) is always blocked.
- `autoMemoryEnabled` — enable Claude Code's auto-memory system (default `false`)
- `pathToClaudeCodeExecutable` — path to the `claude` binary. Useful if your OS/filesystem has the SDK's bundled musl/glibc binaries in a place where they can't run. For example, with Nix you can set the binary to e.g. `"/home/you/.nix-profile/bin/claude"`.


**Notices:** the startup notice points out when `provider.plan` is unset and records `startupNoticeShown` in the global config. There's also a deprecation notice on first use of AskClaude that records its display date as `askClaudeDeprecationShown`.

**Extension providers and models.json:** pi's `modelOverrides` in `~/.pi/agent/models.json` do not work correctly with pi-claude-bridge; they only apply to pi-side settings like compaction threshold. Overriding `contextWindow` or other fields requires editing `src/models.ts` directly — to pin a model to 200K, use `provider.forceTwoHundredK` instead.

**Claude Code's environment:** Claude Code inherits pi's environment. For variables only bridge requests should get (a proxy, a gateway, Bedrock settings), add an `env` object to a `claude-bridge` credential in `~/.pi/agent/auth.json`; its values override pi's, and an empty value removes the variable. Extensions calling a bridge model can pass `env` per request the same way. `CLAUDE_CONFIG_DIR`, `HOME` and `USERPROFILE` can't be set there (the turn fails), since the bridge reads Claude Code's session files through pi's own values.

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

## Tests

`npm run test:unit` for offline tests. `npm test` adds integration tests that hit APIs; set `CLAUDE_BRIDGE_TESTING_ALT_MODEL` in `.env.test` for the alt-provider smoke test.

Integration tests spawn real `pi` and Claude Code subprocesses and need write access to `~/.claude` — a sandbox that blocks it makes `--resume` fail with `No conversation found with session ID`.

## Debugging

Set `CLAUDE_BRIDGE_DEBUG=1` to enable debug output:

- **Bridge log** at `claude-bridge.log` in pi's agent dir (`PI_CODING_AGENT_DIR`, default `~/.pi/agent`) — provider calls, session sync decisions, tool results, CC stderr. Override location with `CLAUDE_BRIDGE_DEBUG_PATH`.
- **Per-query CC CLI logs** at `cc-cli-logs/<timestamp>-<tag>-<seq>.log` in the same directory — the subprocess's own debug stream; tag is `provider` or `askclaude`. Shows CC's view of session loading, API requests, and tool calls.

When filing a bug about a session-resume failure (e.g. "No conversation found"), the most useful attachments are the `syncResult:` lines from the bridge log plus the matching `cc-cli-logs/` file for the failing query.

## Compatibility with other extensions

### Which injection routes reach Claude Code

The bridge forwards pi's structured parts — project context files, skills, custom prompt, appended instructions, and custom prompt sections (`systemPromptOptions.sections`) — and drops the rest. Measured against the request body (`diag/capture-proxy.mjs`):

| Route | Reaches Claude Code |
|---|---|
| `before_agent_start` -> `message` | Yes, as literal prompt text in the user turn |
| `context` editing the last user message | Yes, as literal prompt text |
| `--append-system-prompt` | Yes, with pi's appended instructions |
| `context_with_system` editing the system message | Yes when it wraps pi's prompt; the turn fails when it replaces one |
| `before_agent_start` -> `systemPromptOptions.sections` | Yes, one `<name>` block per section |
| `before_agent_start` -> `systemPrompt` | No, dropped |

Two traps. Returning `systemPrompt` from `before_agent_start` makes pi replace the whole system prompt, discarding any `context_with_system` edit in the same run — only one reaches the request. And system-prompt edits work by *wrapping*: replacing pi's prompt leaves the bridge with nothing to match, so it refuses the turn rather than send Claude Code a request missing your context files, skills and custom instructions. The error names the closest known prompt and where it diverged.

To add instructions, use `message`, `context`, or a system-message edit that keeps pi's prompt intact.

### Hooks written for Claude Code

`~/.claude/settings.json` hooks fire inside bridge turns, so a hook injecting Claude-specific guidance duplicates what pi's extensions already provide. A project's `.claude/settings.json` and `.claude/settings.local.json` are not loaded, so a repo's hooks, `apiKeyHelper` and `env` never run. pi sets `PI_CODING_AGENT=true` for child processes, including the Claude Code child; a hook can skip itself on that:

```sh
[ -n "$PI_CODING_AGENT" ] && exit 0
```

Hooks do not fire on isolated summary queries.

### Compaction and branch summaries

pi runs compaction and branch summaries natively. The bridge routes their `cacheRetention: "none"` calls to isolated Claude Code queries, leaving the live session untouched until pi completes the history rewrite. Other extensions can provide summaries through pi's hooks.

### System prompt rejections

Other extensions can change the system prompt. When the result still contains pi's built-in system prompt text, or the two documentation paths that Anthropic looks for (`docs/custom-provider.md` in the same prompt with `docs/packages.md`), the bridge stops the turn instead of sending it, since Anthropic may otherwise bill these requests as Extra Usage. Fix the source extension before retrying; `CLAUDE_BRIDGE_DEBUG=1` writes the full prompt to the bridge log when this happens.

### Plan usage for footers and quota extensions

The bridge does not show plan usage itself. Claude Code sends a `rate_limit_event` when a usage window changes, and the bridge passes it to pi's `after_provider_response` event as `anthropic-ratelimit-unified-*` headers. Events are not tied to one response: one that arrives after a turn has ended on a tool call is reported on the next provider call, and only the latest is kept. The headers use the names that the Anthropic API uses (for example `anthropic-ratelimit-unified-5h-utilization`). The bridge sends only the headers that it can make from the event: the status, the reset time, the representative claim, the overage status and reset, and the utilization and reset of each window. The status code is always 200. An extension that reads these headers for the built-in `anthropic` provider can also accept `claude-bridge` without other changes.

### Using claude bridge with @gotgenes/pi-subagents

Requires the following in `~/.pi/agent/subagents.json`:

```json
{"promptInheritance": {"claude-bridge": "portable"}}
```

## Session history

The bridge compares conversation content before each fresh query. Unchanged history resumes the Claude Code session. Tree navigation and history edits retain Claude Code's records up to the last safe matching point, then continue in a new session. Model changes import pi's history into a fresh Claude Code session.

Session pointers, content digests and record IDs are saved under `claude-bridge/sessions/` in pi's agent directory (`PI_CODING_AGENT_DIR`, default `~/.pi/agent`). They let the bridge recover its matching prefix after a restart. Running the same pi session simultaneously in multiple bridge processes is unsupported.

## Known issues

**Edits far back in history can still cost cache.** The unchanged prefix is retained, but Anthropic's cache lookup has a limited lookback. A long rewritten suffix can prevent reuse of an earlier cache entry.

**File snapshots in rewritten history can be lost.** Native records before the matching point keep their attachments. A rewritten suffix carries `@file` expansions, but not snapshots Claude Code recorded after editing files; the tool calls and results remain in pi's history.

**System prompt changes mid-session may not reach the model.** Project context (AGENTS.md/CLAUDE.md), skills, and extension-written instructions are captured on the first request and reused while that prompt recording is retained. Start a new session if updated instructions must take effect immediately.

**Exported Anthropic environment variables override the Claude Code child (issue #107).** An exported `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`, or `ANTHROPIC_AUTH_TOKEN` redirects Claude Code to that gateway and every turn fails with its auth error. Unset them for the pi process, or blank them in a `claude-bridge` credential's `env` (see [Configuration](#configuration)).
