/**
 * Registers the native Durable provider in a stock Pi Pocket server. Pocket's drop-in extensions
 * cannot register model providers, and its launcher has no provider flag, so this preload wraps
 * `PocketApp.open` to pass a `configureModels` callback. Load it through NODE_OPTIONS:
 *
 *   NODE_OPTIONS="--import /abs/pi-claude-bridge/src/pocket-preload.ts" npm start -- --cwd ~/code
 *
 * The launcher, npm, and any other Node process also load this file. Each one returns at once
 * unless its entry is Pocket's `src/server/main.ts`. The server then removes this flag from its own
 * NODE_OPTIONS, so Node processes started by Pocket's tools do not inherit it.
 *
 * Environment:
 *   CLAUDE_BRIDGE_POCKET_CWD         Provider cwd. Default: Pocket's --cwd. Claude Code runs no tools here.
 *   CLAUDE_BRIDGE_POCKET_TIMEOUT_MS  Whole-generation deadline. Default: 1800000 (30 minutes).
 */
import { realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SERVER_ENTRY = `${sep}src${sep}server${sep}main.ts`;
const DEFAULT_TIMEOUT_MS = 30 * 60_000;

function serverEntry(): string | undefined {
	const entry = process.argv[1];
	if (!entry) return undefined;
	let real: string;
	try { real = realpathSync(entry); } catch { return undefined; }
	return real.endsWith(SERVER_ENTRY) ? real : undefined;
}

/** NODE_OPTIONS without the `--import` flag that loaded this file. */
export function withoutSelf(nodeOptions: string, self: string): string {
	const tokens = nodeOptions.split(/\s+/).filter(Boolean);
	const kept: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		const value = token === "--import" ? tokens[i + 1] : token.startsWith("--import=") ? token.slice(9) : undefined;
		const unquoted = value?.replace(/^["']|["']$/g, "");
		if (unquoted !== undefined && (unquoted === self || unquoted === pathToFileURL(self).href)) {
			if (token === "--import") i++;
			continue;
		}
		kept.push(token);
	}
	return kept.join(" ");
}

const entry = serverEntry();
if (entry) {
	const self = fileURLToPath(import.meta.url);
	if (process.env.NODE_OPTIONS) {
		const rest = withoutSelf(process.env.NODE_OPTIONS, self);
		if (rest) process.env.NODE_OPTIONS = rest;
		else delete process.env.NODE_OPTIONS;
	}
	const timeoutMs = Number(process.env.CLAUDE_BRIDGE_POCKET_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("CLAUDE_BRIDGE_POCKET_TIMEOUT_MS must be a positive number");
	// The same URL main.ts imports, so this patches the class the server opens.
	const appUrl = pathToFileURL(join(dirname(entry), "app.ts")).href;
	const [{ PocketApp }, { registerDurableProvider }] = await Promise.all([
		import(appUrl),
		import("./durable.ts"),
	]);
	if (typeof PocketApp?.open !== "function") throw new Error(`pi-claude-bridge: ${appUrl} has no PocketApp.open`);
	const open = PocketApp.open;
	PocketApp.open = function (options: { defaultCwd: string; configureModels?: (models: unknown) => void }) {
		const configure = options.configureModels;
		return open.call(this, {
			...options,
			configureModels(models: any) {
				configure?.(models);
				registerDurableProvider(models, { cwd: process.env.CLAUDE_BRIDGE_POCKET_CWD || options.defaultCwd, timeoutMs });
			},
		});
	};
}
