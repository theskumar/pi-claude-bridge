import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";

const self = fileURLToPath(new URL("../src/pocket-preload.ts", import.meta.url));

test("preload is inert outside Pocket's server entry", async () => {
	const before = process.env.NODE_OPTIONS;
	process.env.NODE_OPTIONS = `--import ${self}`;
	try {
		await import("../src/pocket-preload.ts");
		assert.equal(process.env.NODE_OPTIONS, `--import ${self}`);
	} finally {
		if (before === undefined) delete process.env.NODE_OPTIONS;
		else process.env.NODE_OPTIONS = before;
	}
});

test("withoutSelf drops only the flag that loaded the preload", async () => {
	const { withoutSelf } = await import("../src/pocket-preload.ts");
	assert.equal(withoutSelf(`--import ${self}`, self), "");
	assert.equal(withoutSelf(`--max-old-space-size=4096 --import ${self} --import tsx`, self), "--max-old-space-size=4096 --import tsx");
	assert.equal(withoutSelf(`--import=${self} --trace-warnings`, self), "--trace-warnings");
	assert.equal(withoutSelf(`--import "${self}"`, self), "");
	assert.equal(withoutSelf(`--import ${pathToFileURL(self).href}`, self), "");
	assert.equal(withoutSelf("--import /other/preload.ts", self), "--import /other/preload.ts");
});
