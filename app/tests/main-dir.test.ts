import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { mainDir } from "../src/main/app/main-dir";

// TASK-220: the browser host did not start because its path was found from a module that the bundler had moved
// into out/main/chunks. Every main-folder lookup goes through mainDir.
describe("mainDir", () => {
	const root = join(process.cwd(), "out", "main");
	it("is out/main for a module in out/main and for one in out/main/chunks", () => {
		expect(mainDir(pathToFileURL(join(root, "index.js")).href)).toBe(root);
		expect(mainDir(pathToFileURL(join(root, "chunks", "ledger-ab12.js")).href)).toBe(root);
	});

	it("no main module finds a built file from its own folder by itself", () => {
		const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
		const bad = walk(join(__dirname, "..", "src", "main"))
			.filter((f) => f.endsWith(".ts") && !f.endsWith("main-dir.ts"))
			.filter((f) => /new URL\(\s*["']\.{1,2}\/?["']\s*,\s*import\.meta\.url\s*\)/.test(readFileSync(f, "utf8")));
		expect(bad).toEqual([]);
	});
});
