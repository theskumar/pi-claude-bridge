import { formatSkillsForPrompt, type Skill } from "@earendil-works/pi-coding-agent";

import { MCP_SERVER_NAME } from "./tool-names.ts";
export { MCP_SERVER_NAME, MCP_TOOL_PREFIX } from "./tool-names.ts";

/** How Claude Code reaches a skill file: pi's `read` over MCP, Claude Code's native
 *  Read (AskClaude), `indirect` through another tool (codemode) that calls a reader
 *  not exposed at top level, or `none` when no reader is reachable. */
export type SkillReadTool = "mcp" | "native" | "indirect" | "none";

const READ_TOOL_HINT = "Use the read tool to load a skill's file";
const INDIRECT_HINT = "Load a skill's file";

/** Reader for the provider path, from the tools pi declares to the model. Mirrors pi's
 *  own prompt builder: a reader hidden behind another tool keeps the skills but names
 *  no tool. Skills reach the capture only when pi selected `read` (see
 *  recordSystemPrompt), so `codemode` here means `read` is callable from its scripts. */
export function providerSkillReadTool(toolNames: readonly string[]): SkillReadTool {
	if (toolNames.includes("read")) return "mcp";
	if (toolNames.includes("codemode")) return "indirect";
	return "none";
}

export function renderSkillsBlock(skills: Skill[], readTool: SkillReadTool): string | undefined {
	if (readTool === "none" || skills.length === 0) return undefined;
	if (readTool === "indirect") {
		// pi before the `indirect` wording ignores the argument and names the read tool.
		const block = formatSkillsForPrompt(skills, "indirect").trim().replace(READ_TOOL_HINT, INDIRECT_HINT);
		return block || undefined;
	}
	const block = formatSkillsForPrompt(skills).trim();
	if (!block) return undefined;
	return readTool === "mcp" ? rewriteSkillsBlock(block) : block;
}

export function rewriteSkillsBlock(skillsBlock: string): string {
	return skillsBlock.replace(
		READ_TOOL_HINT,
		`Use the read tool (mcp__${MCP_SERVER_NAME}__read) to load a skill's file`,
	);
}
