import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gatherFolderFacts } from "../src/main/sell/facts";
import { noticesText, writeKitFiles } from "../src/main/sell/notices";
import { createFolderReader } from "../src/main/sell/reader";
import { type Answers, computeChecklist, type FolderFacts, type Outside, PART_IDS } from "../src/shared/sell/checklist";
import { DRAFT_MARKER, makeSaleKit, ROUTES, sizeRoute } from "../src/shared/sell/salekit";
import { BRIEF_PARTS, renderFixBrief, verifyFixBrief } from "../src/shared/sell/fixbrief";
import { BRIEF_FILES } from "../src/shared/builds/build";
import { scanFiles } from "../src/main/builds/scan";
import { openFile } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { tempDir } from "./helpers";

const outside = (): Outside => ({
	policy: { outcome: "same", summary: "Rules unchanged.", at: "2026-12-01T00:00:00Z" },
	payout: { ok: true, reason: "Gumroad pays out in PK" },
	demand: { urls: ["https://a.example/1", "https://b.example/2", "https://c.example/3"] },
	build: { kind: "folder", ok: true, artifacts: ["Notes Setup 1.0.0.exe"], installer: ["Notes Setup 1.0.0.exe"], evidence: ["Found it"], at: "2026-12-02T00:00:00Z" },
	tests: null,
	notices: null,
});
function sample(): string {
	const root = tempDir("rozi-kit-app-");
	const w = (rel: string, t: string) => {
		mkdirSync(join(root, rel, ".."), { recursive: true });
		writeFileSync(join(root, rel), t);
	};
	w("package.json", JSON.stringify({ name: "notes", version: "1.0.0", main: "main.js", dependencies: { electron: "^33", "electron-updater": "^6" } }));
	w("package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/marked": { version: "12.0.0", license: "MIT" } } }));
	w("main.js", "const { app } = require('electron');\n");
	return root;
}
function snapshot(root: string): string {
	const out: string[] = [];
	const walk = (d: string) => {
		for (const f of readdirSync(d)) {
			const p = join(d, f);
			const st = statSync(p);
			if (st.isDirectory()) walk(p);
			else out.push(`${p}:${createHash("sha256").update(readFileSync(p)).digest("hex")}:${st.mtimeMs}`);
		}
	};
	walk(root);
	return out.sort().join("\n");
}
/** The owner answers: Gumroad key check, 30 days refund, yes to the rest. */
function answer(f: FolderFacts, o: Outside, pick: Record<string, string> = {}): Answers {
	const a: Answers = {};
	for (let i = 0; i < 3; i++)
		for (const p of computeChecklist(f, a, o).areas.flatMap((x) => x.parts))
			if (p.by === "owner" && p.ask) a[p.id] = { value: pick[p.id] ?? p.ask.options?.[0]?.value ?? "yes", hash: p.ask.hash };
	return a;
}
const kitFor = async (root: string, pick: Record<string, string> = {}) => {
	const f = await gatherFolderFacts(createFolderReader(root), "electron", "desktop");
	const o = outside();
	const r = computeChecklist(f, answer(f, o, pick), o);
	return { f, r, kit: makeSaleKit({ appName: "Notes", facts: f, areas: r.areas, summary: "Notes keeps short notes on your PC.", features: ["Write and search notes"], refund: "30-days", codeStyle: "cjs", notices: noticesText("Notes", f.deps) }) };
};

describe("fix kit (TASK-178)", () => {
	it("every part id has a route", () => {
		for (const id of PART_IDS) expect(typeof ROUTES[id], id).toBe("function");
	});

	it("each missing must-have item gets a draft or a patch; the rest are written owner steps", async () => {
		const { r, kit } = await kitFor(sample(), { "license-keys": "gumroad-check" });
		const open = r.areas.flatMap((a) => a.parts).filter((p) => p.status !== "pass");
		const covered = new Set(kit.files.flatMap((x) => x.parts));
		const f = await gatherFolderFacts(createFolderReader(sample()), "electron", "desktop");
		const byKind = { draft: [] as string[], code: [] as string[], step: [] as string[] };
		for (const p of open) byKind[ROUTES[p.id]({ f, p }).kind].push(p.id);
		expect(byKind.draft.length).toBeGreaterThan(5);
		for (const id of [...byKind.draft, ...byKind.code]) expect(covered.has(id as never), id).toBe(true);
		expect(byKind.draft).toEqual(expect.arrayContaining(["eula", "install-doc", "smartscreen", "changelog", "readme", "faq", "uninstall", "support"]));
		expect(kit.code).toEqual({ route: "patch", parts: ["license-keys"], hours: 4 });
		expect(kit.files.map((x) => x.path)).toEqual(expect.arrayContaining(["EULA.txt", "README.md", "INSTALL.md", "FAQ.md", "UNINSTALL.md", "CHANGELOG.md", "patches/gumroad-license.patch", "patches/LICENSE-KEY-STEPS.md", "FIX-LIST.md"]));
		// Every draft carries the marker; the EULA says it is a template, not legal advice; no real-looking email.
		for (const x of kit.files) if (x.path !== "THIRD-PARTY-NOTICES.txt") expect(x.content, x.path).toContain(DRAFT_MARKER);
		expect(kit.files.find((x) => x.path === "EULA.txt")!.content).toMatch(/not legal advice/);
		expect(kit.files.find((x) => x.path === "INSTALL.md")!.content).toMatch(/SmartScreen/);
		expect(kit.files.map((x) => x.content).join("\n")).not.toMatch(/[\w.+-]+@[\w-]+\.[a-z]{2,}/i);
		// The fix list names each open part once, with its route.
		const list = kit.files.find((x) => x.path === "FIX-LIST.md")!.content;
		for (const p of open) expect(list, p.id).toContain(p.label.replace(/\|/g, "/"));
		expect(kit.steps.map((s) => s.part)).toEqual(byKind.step);
		// Privacy policy only when the app collects data: a tracking package gets PRIVACY.md naming it.
		const ft = { ...f, telemetry: ["@sentry/electron"] };
		const rt = computeChecklist(ft, {}, outside());
		const kt = makeSaleKit({ appName: "Notes", facts: ft, areas: rt.areas, summary: null, features: [], refund: null, codeStyle: "cjs", notices: null });
		expect(kt.files.find((x) => x.path === "PRIVACY.md")?.content).toMatch(/@sentry\/electron/);
		expect(kit.files.some((x) => x.path === "PRIVACY.md")).toBe(false);
	});

	it("a patch only adds new files, and git apply accepts it on a copy of the app", async () => {
		const root = sample();
		const { kit } = await kitFor(root, { "license-keys": "gumroad-check" });
		const patch = kit.files.find((x) => x.path === "patches/gumroad-license.patch")!.content;
		expect(patch.split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---"))).toEqual([]);
		expect(patch).toMatch(/^--- \/dev\/null$/m);
		expect(patch).toContain("https://api.gumroad.com/v2/licenses/verify");
		expect(patch).toContain('increment_uses_count: "false"');
		const copy = tempDir("rozi-kit-copy-");
		cpSync(root, copy, { recursive: true });
		const pf = join(tempDir(), "p.patch");
		writeFileSync(pf, patch);
		execFileSync("git", ["apply", "--check", pf], { cwd: copy });
		execFileSync("git", ["apply", pf], { cwd: copy });
		expect(existsSync(join(copy, "rozi-fix", "gumroad-license.cjs"))).toBe(true);
		// After the owner adds it, Re-check finds the check.
		const f2 = await gatherFolderFacts(createFolderReader(copy), "electron", "desktop");
		expect(f2.licenseCheckHint.join(" ")).toMatch(/gumroad-license\.cjs/);
	});

	it("updates plus licence keys is too big for a patch: it goes to a fix brief; other app types always do", async () => {
		const { f, kit } = await kitFor(sample(), { "license-keys": "gumroad-check" });
		const lk = { ...computeChecklist(f, {}, outside()).areas.flatMap((a) => a.parts).find((p) => p.id === "license-keys")!, status: "fail" as const };
		const up = { ...lk, id: "update-path" as const };
		expect(sizeRoute(f, [lk, up])).toEqual({ route: "brief", parts: ["license-keys", "update-path"], hours: 10 });
		expect(sizeRoute({ ...f, framework: "tauri" }, [lk])).toMatchObject({ route: "brief" });
		expect(kit.code.route).toBe("patch");
	});

	it("an unfilled draft copied into the app does not pass; a filled one does", async () => {
		const root = sample();
		const { kit } = await kitFor(root);
		writeFileSync(join(root, "README.md"), kit.files.find((x) => x.path === "README.md")!.content);
		const f1 = await gatherFolderFacts(createFolderReader(root), "electron", "desktop");
		expect(f1.docs.readme).toBeNull();
		const readme1 = computeChecklist(f1, {}, outside()).areas.flatMap((a) => a.parts).find((p) => p.id === "readme")!;
		expect(readme1.status).toBe("fail");
		expect(readme1.evidence.join(" ")).toMatch(/not filled in yet: README\.md/);
		writeFileSync(join(root, "README.md"), "# Notes\nKeeps notes.\n## Support\nWrite to help@notes.example.com\n");
		const f2 = await gatherFolderFacts(createFolderReader(root), "electron", "desktop");
		expect(f2.docs.readme).toBe("README.md");
		expect(computeChecklist(f2, {}, outside()).areas.flatMap((a) => a.parts).find((p) => p.id === "readme")!.status).toBe("pass");
	});

	it("writes only in Rozi's Projects folder, keeps files the owner changed, and leaves the app folder unchanged", async () => {
		const root = sample();
		const before = snapshot(root);
		const { kit } = await kitFor(root);
		const projects = tempDir("rozi-kit-projects-");
		const w1 = writeKitFiles(projects, "notes-abc123", "sale-kit", root, kit.files, {});
		expect(w1.dir).toBe(join(projects, "notes-abc123", "sale-kit"));
		expect(w1.kept).toEqual([]);
		expect(readFileSync(join(w1.dir, "EULA.txt"), "utf8")).toMatch(/END-USER LICENCE AGREEMENT for Notes/);
		const prev = Object.fromEntries(w1.written.map((x) => [x.path, x.sha256]));
		writeFileSync(join(w1.dir, "FAQ.md"), "my own answers");
		const w2 = writeKitFiles(projects, "notes-abc123", "sale-kit", root, kit.files, prev);
		expect(w2.kept).toEqual(["FAQ.md"]);
		expect(readFileSync(join(w1.dir, "FAQ.md"), "utf8")).toBe("my own answers");
		expect(snapshot(root)).toBe(before);
		// The kit folder may not be in the app folder, nor the app folder in the kit folder.
		expect(() => writeKitFiles(join(root, "rozi"), "notes-abc123", "sale-kit", root, kit.files, {})).toThrow(/overlap/);
		expect(() => writeKitFiles(projects, "notes-abc123", "sale-kit", join(projects, "notes-abc123"), kit.files, {})).toThrow(/overlap/);
		expect(() => writeKitFiles(projects, "notes-abc123", "sale-kit", root, [{ path: "../x.md", content: "x" }], {})).toThrow(/Bad file name/);
	});
});

describe("fix brief (TASK-187)", () => {
	const brokenUpdatesAndKeys = async () => {
		const root = sample();
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "notes", version: "1.0.0", main: "main.js", dependencies: { electron: "^33" } }));
		const f = await gatherFolderFacts(createFolderReader(root), "electron", "desktop");
		const o = outside();
		const r = computeChecklist(f, answer(f, o, { "license-keys": "gumroad-check" }), o);
		const open = r.areas.flatMap((a) => a.parts).filter((p) => p.status !== "pass");
		return { root, f, r, open };
	};

	it("the brief parts are exactly the parts routed to code", () => {
		const f = { kind: "desktop", framework: "electron", docs: { readme: null }, deps: { source: null, file: null, deps: [], command: null, note: null } } as unknown as FolderFacts;
		const code = PART_IDS.filter((id) => ROUTES[id]({ f, p: { id, label: "x", by: "code", status: "fail", evidence: [], ask: null, fix: null } }).kind === "code");
		expect([...code].sort()).toEqual([...BRIEF_PARTS].sort());
	});

	it("a sample app with failing Updates and License keys gets a fix brief with only those gaps", async () => {
		const { f, r, open } = await brokenUpdatesAndKeys();
		expect(r.areas.find((a) => a.id === "updates")!.status).toBe("fail");
		expect(r.areas.find((a) => a.id === "license-keys")!.status).toBe("fail");
		const code = sizeRoute(f, open);
		expect(code).toEqual({ route: "brief", parts: ["license-keys", "update-path"], hours: 10 });
		const gaps = open.filter((p) => code.parts.includes(p.id));
		const files = renderFixBrief({ appName: "Notes", summary: "Notes keeps short notes.", facts: f, gaps });
		expect(Object.keys(files)).toEqual([...BRIEF_FILES]);
		expect(verifyFixBrief(files, ["license-keys", "update-path"])).toEqual({ ok: true, problems: [] });
		expect(scanFiles(files).ok).toBe(true);
		const sell = files["06-sell-ready.md"];
		expect([...sell.matchAll(/\(`([a-z-]+)`\)/g)].map((m) => m[1])).toEqual(["license-keys", "update-path"]);
		expect(files["05-tasks.md"]).toMatch(/Gumroad licence key check/);
		expect(files["05-tasks.md"]).toMatch(/update check/);
		expect(files["05-tasks.md"]).not.toMatch(/copyleft|README|EULA/i);
		expect(files["03-tech.md"]).toMatch(/\| electron-updater \| as electron-builder asks \| MIT \|/);
		expect(files["09-start-prompt.md"]).toMatch(/in the app folder/);
		expect(files["08-hand-back.md"]).toMatch(/same folder/);
		// The check catches a missing gap, an extra one, and a task without a test.
		expect(verifyFixBrief(files, ["license-keys"]).problems.join(" ")).toMatch(/lists "update-path", which is not a gap/);
		expect(verifyFixBrief(files, ["license-keys", "update-path", "deps-copyleft"]).problems.join(" ")).toMatch(/misses the gap "deps-copyleft"/);
		expect(verifyFixBrief({ ...files, "05-tasks.md": files["05-tasks.md"].replace(/^Test: .*$/m, "Test:") }, ["license-keys", "update-path"]).ok).toBe(false);
	});

	it("the database exports a fix brief only after the owner approves its exact files", async () => {
		const d = openFile(join(tempDir(), "rozi.db"));
		try {
			await runMigrations(d, MIGRATIONS);
			d.prepare("INSERT INTO sell_apps (id, request, folder, listing, detection, created_at, updated_at) VALUES ('a', 'r', 'D:/x', '{}', '{}', 't', 't')").run();
			const ins = (id: string, kind: string, by = "code") => d.prepare("INSERT INTO sell_outputs (id, app_id, kind, dir, body, files, files_hash, created_by, created_at) VALUES (?, 'a', ?, 'd', '{}', '[]', 'H', ?, 't')").run(id, kind, by);
			expect(() => ins("x", "brief", "ai")).toThrow(/CHECK/);
			ins("b", "brief");
			ins("k", "kit");
			const set = (id: string, status: string, hash: string | null) => d.prepare("UPDATE sell_outputs SET status = ?, approved_hash = ? WHERE id = ?").run(status, hash, id);
			expect(() => set("b", "exported", null)).toThrow(/only after approval/);
			expect(() => set("b", "approved", "other")).toThrow(/exact files/);
			expect(() => set("k", "approved", "H")).toThrow(/exact files/);
			set("b", "approved", "H");
			set("b", "exported", "H");
			expect(() => d.prepare("UPDATE sell_outputs SET files = '[1]' WHERE id = 'b'").run()).toThrow(/does not change/);
		} finally {
			d.close();
		}
	});
});

describe("fix brief combinations (TASK-187)", () => {
	it("every brief part, alone and together, for 3 desktop types, passes the scan and the check", async () => {
		const root = sample();
		const base = await gatherFolderFacts(createFolderReader(root), "electron", "desktop");
		const part = (id: (typeof BRIEF_PARTS)[number]) => ({ id, label: id, by: "code" as const, status: "fail" as const, ask: null, fix: null, evidence: id === "deps-copyleft" ? ["gpl-editor@2.1.0: GPL-3.0-only", "@scope/odd-pkg@1.0.0-beta.rc: AGPL-3.0-or-later"] : ["No check found"] });
		const sets: (typeof BRIEF_PARTS)[number][][] = [["license-keys"], ["update-path"], ["deps-copyleft"], ["license-keys", "update-path", "deps-copyleft"]];
		for (const fw of ["electron", "tauri", "dotnet-wpf"] as const)
			for (const ids of sets) {
				const files = renderFixBrief({ appName: "Notes", summary: null, facts: { ...base, framework: fw }, gaps: ids.map(part) });
				expect(scanFiles(files), `${fw} ${ids}`).toEqual({ ok: true, problems: [] });
				expect(verifyFixBrief(files, ids), `${fw} ${ids}`).toEqual({ ok: true, problems: [] });
			}
	});
});

describe("fix kit patches (TASK-178)", () => {
	it("both patches, in each code style, apply on a copy and parse", async () => {
		const ts = await import("typescript");
		for (const style of ["ts", "esm", "cjs"] as const)
			for (const which of ["license", "updater"] as const) {
				const root = sample();
				if (which === "updater") writeFileSync(join(root, "package.json"), JSON.stringify({ name: "notes", version: "1.0.0", main: "main.js", dependencies: { electron: "^33" } }));
				const f = await gatherFolderFacts(createFolderReader(root), "electron", "desktop");
				const o = outside();
				const r = computeChecklist(f, answer(f, o, { "license-keys": which === "license" ? "gumroad-check" : "no-check" }), o);
				const kit = makeSaleKit({ appName: "Notes", facts: f, areas: r.areas, summary: null, features: [], refund: null, codeStyle: style, notices: null });
				expect(kit.code.route, `${style} ${which}`).toBe("patch");
				const patch = kit.files.find((x) => x.kind === "patch")!;
				const pf = join(tempDir(), "p.patch");
				writeFileSync(pf, patch.content);
				execFileSync("git", ["apply", "--check", pf], { cwd: root });
				execFileSync("git", ["apply", pf], { cwd: root });
				const ext = style === "ts" ? "ts" : style === "esm" ? "mjs" : "cjs";
				const file = join(root, "rozi-fix", `${which === "license" ? "gumroad-license" : "updater"}.${ext}`);
				const code = readFileSync(file, "utf8");
				if (style === "ts") {
					const out = ts.transpileModule(code, { reportDiagnostics: true, compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
					expect(out.diagnostics ?? [], `${style} ${which}`).toEqual([]);
				} else execFileSync(process.execPath, ["--check", file]);
				if (which === "updater") expect(code).toContain("crossOriginHeaders");
			}
	}, 60_000);
});
