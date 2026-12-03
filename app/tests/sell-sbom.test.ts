import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gatherFolderFacts } from "../src/main/sell/facts";
import { createFolderReader } from "../src/main/sell/reader";
import { computeChecklist, type Outside } from "../src/shared/sell/checklist";
import { licenseCommand, parseCycloneDx } from "../src/shared/sell/licenses";
import { tempDir } from "./helpers";

const outside = (): Outside => ({
	policy: { outcome: "same", summary: "Rules unchanged.", at: "2026-12-01T00:00:00Z" },
	payout: { ok: true, reason: "Gumroad pays out in PK" },
	demand: { urls: ["https://a.example/1", "https://b.example/2", "https://c.example/3"] },
	build: null,
	tests: null,
	notices: "projects/x/sale-kit/THIRD-PARTY-NOTICES.txt",
});
const bom = (components: unknown[]) => JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.6", metadata: { component: { type: "application", name: "tasks" } }, components });

function flutterApp(components: unknown[] | null) {
	const root = tempDir();
	const w = (rel: string, t: string) => {
		mkdirSync(join(root, rel, ".."), { recursive: true });
		writeFileSync(join(root, rel), t);
	};
	w("pubspec.yaml", "name: tasks\nversion: 1.0.0\ndependencies:\n  flutter:\n    sdk: flutter\n  http: ^1.2.0\n");
	w("pubspec.lock", "packages:\n  http:\n    version: \"1.2.0\"\n");
	w("lib/main.dart", "void main() {}\n");
	w("android/app/build.gradle", "android {}\n");
	if (components) w("bom.json", bom(components));
	return root;
}
const partsOf = async (root: string) => {
	const facts = await gatherFolderFacts(createFolderReader(root), "flutter-mobile", "mobile");
	return { facts, parts: computeChecklist(facts, {}, outside()).areas.flatMap((a) => a.parts) };
};

describe("CycloneDX licence lists for app types without licences in their lock files (TASK-219)", () => {
	it("reads ids, names and expressions; nested components; excluded scope is not shipped", () => {
		const d = parseCycloneDx(
			bom([
				{ type: "library", group: "pub.dev", name: "http", version: "1.2.0", licenses: [{ license: { id: "BSD-3-Clause" } }] },
				{ type: "library", name: "dual", version: "2.0.0", licenses: [{ expression: "MIT OR GPL-3.0-only" }] },
				{ type: "library", group: "@scope", name: "x", version: "1.0.0", licenses: [{ license: { name: "Custom licence" } }], components: [{ type: "library", name: "inner", version: "0.1.0", licenses: [{ license: { id: "MIT" } }] }] },
				{ type: "library", name: "test-only", version: "1.0.0", scope: "excluded", licenses: [{ license: { id: "GPL-3.0-only" } }] },
				{ type: "file", name: "readme.txt" },
			]),
		);
		expect(d).toEqual([
			{ name: "pub.dev:http", version: "1.2.0", license: "BSD-3-Clause", dev: false },
			{ name: "dual", version: "2.0.0", license: "(MIT OR GPL-3.0-only)", dev: false },
			{ name: "@scope/x", version: "1.0.0", license: "Custom licence", dev: false },
			{ name: "inner", version: "0.1.0", license: "MIT", dev: false },
			{ name: "test-only", version: "1.0.0", license: "GPL-3.0-only", dev: true },
		]);
		expect(parseCycloneDx('{"bomFormat":"SPDX"}')).toBeNull();
		expect(parseCycloneDx("not json")).toBeNull();
	});

	it("a Flutter sample with no list: licences unknown, and the owner is told how to make the list", async () => {
		const { parts } = await partsOf(flutterApp(null));
		const k = parts.find((p) => p.id === "deps-known")!;
		expect(k.status).toBe("unknown");
		expect(k.evidence.join(" ")).toMatch(/cdxgen -r \. -o bom\.json/);
		expect(licenseCommand(["Cargo.toml"]).command).toMatch(/cdxgen/);
	});

	it("a Flutter sample with a readable licence list passes deps-known; a GPL package still fails deps-copyleft", async () => {
		const ok = await partsOf(flutterApp([{ type: "library", name: "http", version: "1.2.0", licenses: [{ license: { id: "BSD-3-Clause" } }] }, { type: "library", name: "path", version: "1.9.0", licenses: [{ license: { id: "BSD-3-Clause" } }] }]));
		expect(ok.facts.deps.source).toBe("cyclonedx");
		expect(ok.parts.find((p) => p.id === "deps-known")).toMatchObject({ status: "pass", evidence: ["2 package(s) read from bom.json"] });
		expect(ok.parts.find((p) => p.id === "deps-copyleft")!.status).toBe("pass");

		const gpl = await partsOf(flutterApp([{ type: "library", name: "http", version: "1.2.0", licenses: [{ license: { id: "BSD-3-Clause" } }] }, { type: "library", name: "gpl_charts", version: "3.0.0", licenses: [{ license: { id: "GPL-3.0-only" } }] }, { type: "library", name: "mystery", version: "0.1.0" }]));
		const cp = gpl.parts.find((p) => p.id === "deps-copyleft")!;
		expect(cp.status).toBe("fail");
		expect(cp.evidence.join(" ")).toContain("gpl_charts@3.0.0: GPL-3.0-only");
		// A package with no licence becomes the owner's question.
		expect(gpl.parts.find((p) => p.id === "deps-unclear")).toMatchObject({ status: "needs-owner" });
	});

	it("Rozi only reads the list: the folder is unchanged and the Sell code runs nothing", async () => {
		const root = flutterApp([{ type: "library", name: "http", version: "1.2.0", licenses: [{ license: { id: "MIT" } }] }]);
		const before = readFileSync(join(root, "bom.json"), "utf8");
		await partsOf(root);
		expect(readFileSync(join(root, "bom.json"), "utf8")).toBe(before);
		const src = readFileSync(join(import.meta.dirname, "..", "src/main/sell/facts.ts"), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
		expect(src).not.toMatch(/node:child_process|(?<![.\w])(exec|execFile|spawn|fork|eval)\s*\(/);
	});
});
