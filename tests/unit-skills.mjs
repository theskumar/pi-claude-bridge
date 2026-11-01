import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { providerSkillReadTool, renderSkillsBlock } from "../src/skills.js";

function skill(name, { disabled = false } = {}) {
	return {
		name,
		description: `${name} description`,
		filePath: `/skills/${name}/SKILL.md`,
		baseDir: `/skills/${name}`,
		sourceInfo: { source: "test", scope: "temporary", origin: "top-level" },
		disableModelInvocation: disabled,
	};
}

describe("skills block rendering", () => {
	it("formats skills and names the MCP read tool for provider queries", () => {
		const result = renderSkillsBlock([skill("browser")], "mcp");
		assert.ok(result?.startsWith("The following skills"));
		assert.match(result, /Use the read tool \(mcp__custom-tools__read\)/);
		assert.match(result, /<location>\/skills\/browser\/SKILL\.md<\/location>/);
	});

	it("keeps the native read-tool instruction for AskClaude", () => {
		const result = renderSkillsBlock([skill("browser")], "native");
		assert.match(result, /Use the read tool to load/);
		assert.doesNotMatch(result, /mcp__custom-tools__read/);
	});

	it("names no tool when the reader is reachable only through another tool", () => {
		const result = renderSkillsBlock([skill("browser")], "indirect");
		assert.ok(result?.startsWith("The following skills"));
		assert.match(result, /Load a skill's file when the task matches/);
		assert.doesNotMatch(result, /read tool/);
		assert.match(result, /<available_skills>/);
		assert.match(result, /<name>browser<\/name>/);
		assert.equal(renderSkillsBlock([], "indirect"), undefined);
		assert.equal(renderSkillsBlock([skill("hidden", { disabled: true })], "indirect"), undefined);
	});

	it("emits nothing without a usable reader or visible skills", () => {
		assert.equal(renderSkillsBlock([skill("browser")], "none"), undefined);
		assert.equal(renderSkillsBlock([], "mcp"), undefined);
		assert.equal(renderSkillsBlock([skill("hidden", { disabled: true })], "mcp"), undefined);
	});

	it("picks the provider reader from the top-level tools", () => {
		assert.equal(providerSkillReadTool(["read", "bash"]), "mcp");
		assert.equal(providerSkillReadTool(["read", "codemode"]), "mcp");
		assert.equal(providerSkillReadTool(["codemode"]), "indirect");
		assert.equal(providerSkillReadTool(["bash", "edit"]), "none");
		assert.equal(providerSkillReadTool([]), "none");
	});

	it("uses Pi's XML escaping", () => {
		const escaped = skill("browser");
		escaped.description = "read <this> & that";
		assert.match(renderSkillsBlock([escaped], "native"), /read &lt;this&gt; &amp; that/);
	});
});
