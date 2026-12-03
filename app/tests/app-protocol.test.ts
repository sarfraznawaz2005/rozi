import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ protocol: {} }));
const { resolveAppFile } = await import("../src/main/app/app-protocol");

const root = join("C:", "rozi", "out", "renderer");

describe("rozi://app/ file mapping", () => {
	it("serves files inside the renderer folder", () => {
		expect(resolveAppFile("rozi://app/index.html", root)).toBe(join(root, "index.html"));
		expect(resolveAppFile("rozi://app/", root)).toBe(join(root, "index.html"));
		expect(resolveAppFile("rozi://app/assets/index-1.js?x=1#/settings", root)).toBe(join(root, "assets", "index-1.js"));
	});

	it("refuses anything outside it", () => {
		for (const bad of [
			"rozi://app/../main/index.js",
			"rozi://app/%2e%2e/main/index.js",
			"rozi://app/assets/%2e%2e%2f%2e%2e%2fmain%2findex.js",
			"rozi://app/..%5c..%5cmain%5cindex.js",
			"rozi://app/C:/Windows/win.ini",
			"rozi://app/%00index.html",
			"rozi://other/index.html",
			"file:///C:/rozi/out/renderer/index.html",
			"rozi://app/%E0%A4%A",
			"not a url",
		]) {
			const got = resolveAppFile(bad, root);
			if (got !== null) expect(got.startsWith(root + "\\") || got.startsWith(root + "/"), bad).toBe(true);
		}
		expect(resolveAppFile("rozi://app/../main/index.js", root)).not.toBe(join(root, "..", "main", "index.js"));
		expect(resolveAppFile("rozi://app/..%5c..%5cmain%5cindex.js", root)).toBeNull();
		expect(resolveAppFile("rozi://other/index.html", root)).toBeNull();
		expect(resolveAppFile("rozi://app/%00index.html", root)).toBeNull();
	});
});
