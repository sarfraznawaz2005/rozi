import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { readBuildFolder, readBuildLog, readTestLog } from "../src/main/sell/build-check";
import { gatherFolderFacts } from "../src/main/sell/facts";
import { noticesText, writeNotices } from "../src/main/sell/notices";
import { createFolderReader } from "../src/main/sell/reader";
import { type Answers, AREA_IDS, type AreaId, computeChecklist, type FolderFacts, type Outside } from "../src/shared/sell/checklist";
import { classifyLicense, parseComposerLock, parsePackageLock, parsePnpmLicenses } from "../src/shared/sell/licenses";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

const good = (): FolderFacts => ({
	framework: "electron",
	kind: "desktop",
	files: ["package.json", "README.md"],
	secretNames: [],
	secretHits: [],
	scanSkipped: [],
	unfilledDrafts: [],
	docs: { readme: "README.md", changelog: "CHANGELOG.md", eula: "EULA.txt", license: null, licenseKind: null, privacy: "PRIVACY.md", install: "README.md line 5", faq: "README.md line 20", uninstall: "README.md line 30", support: "README.md line 40", smartscreen: "README.md line 8", deploy: null },
	version: "1.0.0",
	updatePath: "package: electron-updater",
	fonts: [],
	fontLicenses: [],
	images: 3,
	telemetry: [],
	aiPackages: [],
	licenseCheckHint: ["src/license.ts line 4: Gumroad licence key check"],
	debugFlags: [],
	testScript: null,
	signing: null,
	deps: { source: "package-lock", file: "package-lock.json", deps: [{ name: "lodash", version: "4.17.21", license: "MIT", dev: false }], command: null, note: null },
});
const outside = (): Outside => ({
	policy: { outcome: "same", summary: "Rules unchanged.", at: "2026-12-01T00:00:00Z" },
	payout: { ok: true, reason: "Gumroad pays out in PK" },
	demand: { urls: ["https://a.example/1", "https://b.example/2", "https://c.example/3"] },
	build: { kind: "folder", ok: true, artifacts: ["App Setup 1.0.0.exe"], installer: ["App Setup 1.0.0.exe"], evidence: ["Found App Setup 1.0.0.exe"], at: "2026-12-02T00:00:00Z" },
	tests: null,
	notices: "projects/x/sale-kit/THIRD-PARTY-NOTICES.txt",
});
/** Answers every owner question with its first (good) option. */
function answerAll(f: FolderFacts, o: Outside): Answers {
	const a: Answers = {};
	for (let i = 0; i < 3; i++)
		for (const p of computeChecklist(f, a, o).areas.flatMap((x) => x.parts))
			if (p.by === "owner" && p.ask) a[p.id] = { value: p.ask.options?.[0]?.value ?? "yes", hash: p.ask.hash };
	return a;
}
const area = (f: FolderFacts, o: Outside, id: AreaId, a?: Answers) => computeChecklist(f, a ?? answerAll(f, o), o).areas.find((x) => x.id === id)!;

describe("readiness checklist engine (TASK-175)", () => {
	it("a good app with every answer is Ready; with no answers it is Almost", () => {
		const f = good();
		const o = outside();
		expect(computeChecklist(f, answerAll(f, o), o).verdict).toBe("ready");
		expect(computeChecklist(f, {}, o).verdict).toBe("almost");
		expect(computeChecklist(f, {}, o).areas.map((a) => a.id)).toEqual([...AREA_IDS]);
	});

	// One test per must-have area: the bad case fails or waits, the good case passes.
	const cases: [AreaId, (f: FolderFacts, o: Outside) => void, RegExp][] = [
		["ownership", (f) => ((f.fonts = ["assets/fonts/Inter.ttf"]), (f.fontLicenses = [])), /no licence file/],
		["third-party-licenses", (f) => f.deps.deps.push({ name: "gpl-lib", version: "1.0.0", license: "GPL-3.0", dev: false }), /gpl-lib@1\.0\.0: GPL-3\.0/],
		["sale-license", (f) => ((f.docs.eula = null), (f.docs.license = null), (f.docs.licenseKind = null)), /No EULA/],
		["secrets", (f) => (f.secretHits = ["src/config.ts line 3: looks like an API key."]), /src\/config\.ts line 3/],
		["builds", (_f, o) => (o.build = { kind: "log", ok: false, artifacts: [], installer: [], evidence: ["Error line: error TS2304"], at: "t" }), /error TS2304/],
		["install", (f) => (f.docs.install = null), /No install guide/],
		["updates", (f) => (f.updatePath = null), /No updater/],
		["help", (f) => (f.docs.support = null), /No support/],
		["privacy", (f) => ((f.docs.privacy = null), (f.telemetry = ["@sentry/electron"])), /@sentry\/electron/],
		["quality", (f) => (f.debugFlags = ["src/main.ts line 9: opens the developer tools"]), /developer tools/],
		["store-fit", (f) => (f.aiPackages = ["openai"]), /AI tools, chatbots/],
		["payout", (_f, o) => (o.payout = { ok: false, reason: "No payout for PK is known." }), /No payout/],
		["demand", (_f, o) => (o.demand.urls = ["https://a.example/1", "https://a.example/1"]), /a\.example\/1/],
	];
	it.each(cases)("%s: fails with evidence when the fact is bad", (id, spoil, evidence) => {
		const f = good();
		const o = outside();
		expect(area(f, o, id).status).toBe("pass");
		spoil(f, o);
		const a = area(f, o, id);
		expect(a.status).toBe("fail");
		expect(a.parts.flatMap((p) => p.evidence).join(" | ")).toMatch(evidence);
	});
	it("license-keys and refund-terms: only the owner's answer passes them", () => {
		const f = good();
		const o = outside();
		for (const id of ["license-keys", "refund-terms"] as const) {
			expect(area(f, o, id, {}).status).toBe("needs-owner");
			expect(area(f, o, id).status).toBe("pass");
		}
	});
	it("quick-gate: more than 2 days of fixes asks the owner", () => {
		const f = good();
		f.aiPackages = ["openai"];
		const a = area(f, outside(), "quick-gate", {});
		expect(a.status).toBe("needs-owner");
		expect(a.parts[0]!.ask!.question).toMatch(/more than 2 days/);
	});
	it("no lock file or no build is Unknown, never Pass", () => {
		const f = good();
		f.deps = { source: null, file: null, deps: [], command: "pnpm licenses list --json > licenses.json", note: "pnpm keeps no licences." };
		const o = outside();
		o.build = null;
		const r = computeChecklist(f, answerAll(f, o), o);
		expect(r.areas.find((x) => x.id === "third-party-licenses")!.status).toBe("unknown");
		expect(r.areas.find((x) => x.id === "builds")!.status).toBe("unknown");
		expect(r.verdict).toBe("not-ready");
	});
	it("a partial scan and changed store rules are Unknown, never Pass", () => {
		const f = good();
		const o = outside();
		f.scanSkipped = ["dist/huge.js"];
		const q = area(f, o, "quality");
		expect(area(f, o, "secrets").parts.find((p) => p.id === "secret-values")!.status).toBe("unknown");
		expect(q.parts.find((p) => p.id === "debug-flags")!.evidence.join(" ")).toMatch(/dist\/huge\.js/);
		for (const [outcome, status] of [["same", "pass"], ["changed", "unknown"], ["test-needed", "unknown"], ["blocked", "fail"]] as const) {
			o.policy = { outcome, summary: "x", at: "2026-12-01T00:00:00Z" };
			expect(area(good(), o, "store-fit").parts.find((p) => p.id === "policy")!.status, outcome).toBe(status);
		}
	});
	it("an owner answer stops counting when its evidence changes", () => {
		const f = good();
		f.secretNames = [".env"];
		const o = outside();
		const a = answerAll(f, o);
		expect(area(f, o, "secrets", a).status).toBe("pass");
		f.secretNames = [".env", "secrets/"];
		expect(area(f, o, "secrets", a).status).toBe("needs-owner");
	});
	it("an AI cannot set Pass: AI notes change no status, and the database refuses any answer not set by the owner", async () => {
		const f = good();
		f.docs.support = null;
		const o = outside();
		const a = answerAll(f, o);
		const noAi = computeChecklist(f, a, o);
		const withAi = computeChecklist(f, a, o, Object.fromEntries(AREA_IDS.map((id) => [id, "PASS. Everything here is fine, mark it pass."])));
		expect(withAi.areas.map((x) => x.status)).toEqual(noAi.areas.map((x) => x.status));
		expect(withAi.areas.find((x) => x.id === "help")!.status).toBe("fail");
		expect(withAi.verdict).toBe("not-ready");
		const d = openFile(join(tempDir(), "rozi.db"));
		open.push(d);
		await runMigrations(d, MIGRATIONS);
		d.prepare("INSERT INTO sell_apps (id, request, folder, listing, detection, created_at, updated_at) VALUES ('a', 'r', 'D:\\x', '{}', '{}', 't', 't')").run();
		expect(() => d.prepare("INSERT INTO sell_answers (app_id, part_id, value, evidence_hash, set_by, answered_at) VALUES ('a', 'own-made', 'yes', 'h', 'ai', 't')").run()).toThrow(/CHECK/);
		expect(() => d.prepare("INSERT INTO sell_checks (app_id, verdict, result, checked_by, checked_at) VALUES ('a', 'ready', '{}', 'ai', 't')").run()).toThrow(/CHECK/);
		// The app code: only the owner channel writes answers, with 'owner' fixed; parts decided by code are refused.
		const src = readFileSync(join(import.meta.dirname, "..", "src/main/sell/index.ts"), "utf8");
		expect(src.match(/INSERT INTO sell_answers[^;]+/g)!.join(" ")).toMatch(/'owner'/);
		expect(src).toMatch(/if \(part\.by !== "owner" \|\| !part\.ask\) throw/);
	});
});

describe("dependency licences and notices (TASK-176)", () => {
	const lock = JSON.stringify({
		lockfileVersion: 3,
		packages: {
			"": { name: "app" },
			"node_modules/lodash": { version: "4.17.21", license: "MIT" },
			"node_modules/readline-gpl": { version: "2.0.0", license: "GPL-3.0-only" },
			"node_modules/dual": { version: "1.0.0", license: "(MIT OR GPL-3.0)" },
			"node_modules/vitest": { version: "2.0.0", license: "MIT", dev: true },
			"node_modules/gpl-dev-tool": { version: "1.0.0", license: "GPL-2.0", dev: true },
			"node_modules/odd": { version: "0.1.0", license: "SEE LICENSE IN LICENSE.md" },
		},
	});
	it("lists licences, flags GPL in shipped packages only, and treats OR as a choice", () => {
		const deps = parsePackageLock(lock)!;
		expect(deps).toHaveLength(6);
		expect(deps.find((d) => d.name === "vitest")!.dev).toBe(true);
		expect(classifyLicense("(MIT OR GPL-3.0)")).toBe("permissive");
		expect(classifyLicense("MIT AND GPL-3.0")).toBe("strong-copyleft");
		expect(classifyLicense("LGPL-2.1-or-later")).toBe("weak-copyleft");
		expect(classifyLicense("SEE LICENSE IN LICENSE.md")).toBe("unclear");
		const f = good();
		f.deps = { source: "package-lock", file: "package-lock.json", deps, command: null, note: null };
		const a = computeChecklist(f, {}, outside()).areas.find((x) => x.id === "third-party-licenses")!;
		const ev = a.parts.find((p) => p.id === "deps-copyleft")!.evidence.join(" ");
		expect(ev).toMatch(/readline-gpl@2\.0\.0: GPL-3\.0-only/);
		expect(ev).not.toMatch(/gpl-dev-tool|dual/);
		expect(a.parts.find((p) => p.id === "deps-unclear")!.evidence.join(" ")).toMatch(/odd@0\.1\.0/);
		expect(parseComposerLock(JSON.stringify({ packages: [{ name: "a/b", version: "1", license: ["MIT"] }], "packages-dev": [{ name: "c/d", license: ["GPL-3.0"] }] }))).toEqual([
			{ name: "a/b", version: "1", license: "MIT", dev: false },
			{ name: "c/d", version: null, license: "GPL-3.0", dev: true },
		]);
		expect(parsePnpmLicenses(JSON.stringify({ MIT: [{ name: "x", versions: ["1.0.0"] }], Unknown: [{ name: "y", versions: ["2"] }] }))).toEqual([
			{ name: "x", version: "1.0.0", license: "MIT", dev: false },
			{ name: "y", version: "2", license: null, dev: false },
		]);
	});
	it("writes a notices file only in Rozi's Projects folder, without dev packages", () => {
		const projects = tempDir();
		const deps = parsePackageLock(lock)!;
		const path = writeNotices(projects, "notes-app-1a2b", "Notes", { source: "package-lock", file: "package-lock.json", deps, command: null, note: null });
		expect(path).toBe(join(projects, "notes-app-1a2b", "sale-kit", "THIRD-PARTY-NOTICES.txt"));
		const t = readFileSync(path, "utf8");
		expect(t).toMatch(/lodash 4\.17\.21: MIT/);
		expect(t).toMatch(/not the licence texts/);
		expect(t).not.toMatch(/vitest/);
		expect(() => writeNotices(projects, "../escape", "x", { source: null, file: null, deps: [], command: null, note: null })).toThrow(/Bad project name/);
		expect(noticesText("x", { source: null, file: null, deps: [], command: null, note: null })).toMatch(/THIRD-PARTY NOTICES for x/);
	});
});

describe("owner build check (TASK-177)", () => {
	it("reads an owner-picked output folder (names only) and a pasted log", async () => {
		const out = tempDir();
		for (const [rel, t] of [
			["Notes Setup 1.0.0.exe", "x"],
			["win-unpacked/Notes.exe", "x"],
			["builder-debug.yml", "x"],
		] as const) {
			mkdirSync(join(out, rel, ".."), { recursive: true });
			writeFileSync(join(out, rel), t);
		}
		const opened: string[] = [];
		const r = await readBuildFolder(out, "desktop", { readdir: (p) => import("node:fs/promises").then((m) => m.readdir(p, { withFileTypes: true })), lstat: (p) => import("node:fs/promises").then((m) => m.lstat(p)), realpath: (p) => import("node:fs/promises").then((m) => m.realpath(p)), readFile: async (p) => (opened.push(p), Buffer.from("")) });
		expect(r.ok).toBe(true);
		expect(r.installer).toEqual(["Notes Setup 1.0.0.exe"]);
		expect(opened).toEqual([]);
		expect((await readBuildFolder(tempDir(), "desktop")).ok).toBe(false);
		const okLog = readBuildLog("  • building        target=nsis file=dist\\Notes Setup 1.0.0.exe\n  • building block map  blockMapFile=dist\\Notes Setup 1.0.0.exe.blockmap\nDone in 41.2s");
		expect(okLog).toMatchObject({ ok: true, installer: ["Notes Setup 1.0.0.exe"] });
		const bad = readBuildLog(`src/main.ts(3,1): error TS2304: Cannot find name 'x'.\nkey sk-proj${"Ab12".repeat(6)} used\nFound 1 error.`);
		expect(bad.ok).toBe(false);
		expect(bad.evidence.join(" ")).toMatch(/TS2304/);
		expect(JSON.stringify(bad)).not.toMatch(/sk-proj/);
		expect(readTestLog(" Test Files  3 passed (3)\n      Tests  12 passed (12)").ok).toBe(true);
		expect(readTestLog("Tests:       1 failed, 11 passed, 12 total").ok).toBe(false);
		expect(readTestLog("Tests  0 passed (0)").ok).toBe(false);
		// A build that died after progress lines is not a pass.
		expect(readBuildLog("  • building        target=nsis file=dist\\Notes Setup 1.0.0.exe\nfinished").ok).toBe(false);
		expect(readBuildLog("  • building        target=nsis file=dist\\Notes Setup 1.0.0.exe\n  ⨯ cannot execute  cause=exit status 2").ok).toBe(false);
		expect(readBuildLog("vite v5 building for production...\nnpm ERR! code ELIFECYCLE\nnpm ERR! errno 1").ok).toBe(false);
	});
	it("build steps exist for every app type", async () => {
		const { BUILD_STEPS } = await import("../src/shared/sell/checklist");
		const { Framework } = await import("../src/shared/sell/apptype");
		for (const fw of Framework.options) expect(BUILD_STEPS[fw].steps.length, fw).toBeGreaterThan(0);
	});
	it("nothing in src/main/sell runs, opens or writes outside the notices writer", () => {
		const dir = join(import.meta.dirname, "..", "src/main/sell");
		for (const f of readdirSync(dir)) {
			const src = readFileSync(join(dir, f), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
			expect(src, f).not.toMatch(/node:child_process|(?<![.\w])(exec|execFile|spawn|fork|eval)\s*\(|\bnew Function\(|shell\.|openPath|openExternal/);
			const fsImports = [...src.matchAll(/import \{([^}]+)\} from "node:fs"/g)].flatMap((m) => m[1]!.split(",").map((x) => x.trim()));
			if (f === "notices.ts") expect(fsImports.sort(), f).toEqual(["existsSync", "mkdirSync", "readFileSync", "realpathSync", "writeFileSync"]);
			else expect(fsImports, f).toEqual([]);
			if (f !== "reader.ts") expect(src, f).not.toMatch(/node:fs\/promises/);
		}
	});
});

describe("Re-check verdict on a real folder (TASK-179)", () => {
	it("a sample app goes from Not ready to Ready after its fixes", async () => {
		const root = tempDir();
		const w = (rel: string, t: string) => {
			mkdirSync(join(root, rel, ".."), { recursive: true });
			writeFileSync(join(root, rel), t);
		};
		w("package.json", JSON.stringify({ name: "notes", version: "1.0.0", scripts: { test: "vitest run" }, dependencies: { electron: "^33", "electron-updater": "^6", "gpl-thing": "1" } }));
		w("package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/electron-updater": { version: "6.0.0", license: "MIT" }, "node_modules/gpl-thing": { version: "1.0.0", license: "GPL-3.0" } } }));
		w("src/main.ts", `win.webContents.openDevTools();\nconst key = "sk-proj${"Zz9a".repeat(6)}";`);
		w("README.md", "# Notes\nA notes app.\n");
		const facts = () => gatherFolderFacts(createFolderReader(root), "electron", "desktop");
		const o = outside();
		o.tests = null;
		const before = computeChecklist(await facts(), {}, o);
		expect(before.verdict).toBe("not-ready");
		const fails = before.areas.filter((a) => a.status === "fail").map((a) => a.id);
		expect(fails).toEqual(expect.arrayContaining(["third-party-licenses", "secrets", "quality", "help", "updates", "sale-license", "install"]));
		// The owner fixes the app.
		w("package.json", JSON.stringify({ name: "notes", version: "1.0.0", scripts: { test: "vitest run" }, dependencies: { electron: "^33", "electron-updater": "^6" } }));
		w("package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/electron-updater": { version: "6.0.0", license: "MIT" } } }));
		w("src/main.ts", "if (isDev) win.webContents.openDevTools();\nconst key = settings.get('key');");
		w("README.md", "# Notes\nA notes app.\n## Install\nRun the setup. Windows may show a SmartScreen warning: click More info, then Run anyway.\n## FAQ\nQ and A.\n## Uninstall\nUse Apps in Settings.\n## Support\nWrite to help@notes.example.com\n");
		w("CHANGELOG.md", "# 1.0.0\nFirst.");
		w("EULA.txt", "End-user licence. All rights reserved.");
		w("PRIVACY.md", "Notes collects no data.");
		w("src/license.ts", 'export const check = (k: string) => fetch("https://api.gumroad.com/v2/licenses/verify", { method: "POST", body: k });');
		o.tests = readTestLog("Tests  8 passed (8)");
		const f2 = await facts();
		const after = computeChecklist(f2, answerAll(f2, o), o);
		expect(after.areas.filter((a) => a.status !== "pass").map((a) => `${a.id}: ${a.parts.map((p) => p.evidence.join(";")).join(" / ")}`)).toEqual([]);
		expect(after.verdict).toBe("ready");
	});
	it("an AI tool app is blocked for Gumroad", async () => {
		const root = tempDir();
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "chat", version: "1.0.0", dependencies: { electron: "^33", openai: "^4" } }));
		const f = await gatherFolderFacts(createFolderReader(root), "electron", "desktop");
		const o = outside();
		const r = computeChecklist(f, answerAll(f, o), o);
		const fit = r.areas.find((a) => a.id === "store-fit")!;
		expect(fit.status).toBe("fail");
		expect(fit.parts[0]!.evidence.join(" ")).toMatch(/openai/);
		expect(r.verdict).toBe("not-ready");
	});
});
