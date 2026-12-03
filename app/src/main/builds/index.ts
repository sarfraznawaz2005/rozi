import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { app, BrowserWindow, shell } from "electron";
import { type BuildOutputView, type BuildView, buildsChannels, buildsEvents } from "@shared/ipc/builds";
import { BRIEF_FILES, BriefOut, BUILDER_EXTS, BuilderOut, checkBriefOut, checkBuilderOut, renderBrief, slugOf, verifyBrief } from "@shared/builds/build";
import { refusalText } from "@shared/orders/rules";
import { extractJson } from "../ai/structured";
import { activity } from "../activity";
import { ai } from "../ai";
import { createSkillStore } from "../agents/skills";
import { untrustedRules, wrapUntrusted } from "../agents/tools/untrusted";
import { appFolders } from "../app/folders";
import { db } from "../db/connection";
import { ideas } from "../ideas";
import { directAgentCall } from "../ideas/stopped";
import { handle } from "../ipc/register";
import { renderer } from "../render";
import { scanFiles } from "./scan";
import { BuildError, type Builds, createBuilds, type OutputRow, type StoredFile } from "./store";
import { makeZip } from "./zip";

/**
 * The Builder (TASK-145), the no-run rule (TASK-146), build briefs (TASK-184) and the brief safety scan (TASK-186).
 * PLAN sections 7c and 8. The Builder is one model call with NO tools: it returns file text as JSON, and code writes it
 * into projects/<slug>/ (a folder name made by code). Nothing here runs, opens or imports what the model wrote:
 * HTML is shown only as a PNG from the locked page, other files as plain text. The owner runs code by hand.
 */

const changed = () => {
	for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(buildsEvents.changed);
};
let store: Builds | null = null;
export function builds(): Builds {
	store ??= createBuilds({ getDb: db, onChange: changed });
	return store;
}

let skills: ReturnType<typeof createSkillStore> | null = null;
const slotName = () => {
	const s = ai().describeSlot("main");
	return `${s.providerName} (${s.modelId})`;
};
function shapeIssues(e: unknown): string {
	const issues = (e as { issues?: { path: PropertyKey[]; message: string }[] }).issues;
	if (!Array.isArray(issues)) return String((e as Error)?.message ?? e).slice(0, 300);
	return issues
		.slice(0, 8)
		.map((i) => `${i.path.map(String).join(".") || "reply"}: ${i.message}`)
		.join("; ");
}

// ---------- files on disk: only inside projects/<slug>/<part>/ ----------
const partOf = (kind: OutputRow["kind"]) => (kind === "files" ? "build" : "build-brief");
export const outputDir = (o: Pick<OutputRow, "slug" | "kind">) => join(appFolders().projects, o.slug, partOf(o.kind));

/** The full path of a file of an output, or an error if it leaves the folder (also through a link on disk). */
function safeFile(dir: string, path: string, create: boolean): string {
	const full = resolve(dir, path);
	const rel = relative(dir, full);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new BuildError("The path leaves the project folder.");
	if (create) mkdirSync(dirname(full), { recursive: true });
	const realDir = realpathSync(dir);
	const realParent = realpathSync(dirname(full));
	const r = relative(realDir, realParent);
	if (r.startsWith("..") || isAbsolute(r)) throw new BuildError("The path leaves the project folder.");
	return full;
}

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const setHash = (files: StoredFile[]) => sha([...files].sort((a, b) => a.path.localeCompare(b.path)).map((f) => `${f.path}\0${f.sha256}\n`).join(""));

function writeOutput(dir: string, files: { path: string; content: string }[]): StoredFile[] {
	mkdirSync(dir, { recursive: true });
	return files.map((f) => {
		const full = safeFile(dir, f.path, true);
		const bytes = Buffer.from(f.content, "utf8");
		writeFileSync(full, bytes, { flag: "wx" }); // never overwrite: every output has its own new folder
		return { path: f.path.replace(/\\/g, "/"), size: bytes.length, sha256: sha(bytes) };
	});
}

/** The output's files as they are on disk now. A missing file reads as empty. */
function readOutput(o: OutputRow): { texts: Record<string, string>; files: StoredFile[] } {
	const dir = outputDir(o);
	const texts: Record<string, string> = {};
	const files: StoredFile[] = [];
	for (const f of o.files) {
		let bytes = Buffer.alloc(0);
		try {
			bytes = readFileSync(safeFile(dir, f.path, false));
		} catch {}
		texts[f.path] = bytes.toString("utf8");
		files.push({ path: f.path, size: bytes.length, sha256: sha(bytes) });
	}
	return { texts, files };
}

// ---------- views ----------
function outputView(o: OutputRow): BuildOutputView {
	const now = readOutput(o);
	const body = o.body as { name?: string; summary?: string; ownerSteps?: { what: string; command: string | null }[] };
	return {
		id: o.id,
		kind: o.kind,
		slug: o.slug,
		status: o.status,
		name: body.name ?? "",
		summary: body.summary ?? "",
		files: o.files,
		ownerSteps: body.ownerSteps ?? [],
		scan: scanFiles(now.texts).problems,
		verify: o.kind === "brief" ? verifyBrief(now.texts).problems : [],
		changedOnDisk: setHash(now.files) !== o.filesHash,
		approvedAt: o.approvedAt,
		exportedAt: o.exportedAt,
		zipName: o.zipName,
		createdBy: o.createdBy,
		createdAt: o.createdAt,
	};
}
function view(buildId: string): BuildView {
	const r = builds().request(buildId);
	const o = builds().outputOf(buildId);
	return { id: r.id, ideaId: r.ideaId, title: r.title, path: r.path, planVersion: r.planVersion, requestedAt: r.requestedAt, output: o ? outputView(o) : null };
}

// ---------- the Builder and the brief writer: one call each, no tools ----------
const BUILDER_SYSTEM = `You are Rozi's Builder. You write ONE small, self-contained template or tool as text files. You have no tools:
you cannot run, test, install or download anything, and nobody runs your files automatically. The owner reads them first.
Rules: plain files only (${BUILDER_EXTS.join(" ")}; no .js, .py, .css, .bat, .ps1 or .exe). A web page must work alone and offline:
all styles and scripts inside the one .html file, no separate or outside files, fonts or images (data: images are fine), no script
that makes network requests or opens pages, no tracking. No secrets, emails or phone numbers. Add a README.md that
says what the files are and how to use them. If something must be run, put it in ownerSteps with the exact command; no downloads,
no admin rights, no global installs. Return JSON only.`;

const BRIEF_SYSTEM = `You are Rozi's Builder, writing a build brief for a bigger app. An outside AI coding tool builds the app from it;
the owner starts that tool. You write sections 1 to 5 only: goal, system design (parts, connections, data, a Mermaid diagram),
tech choice (only free tools with an SPDX licence such as MIT or Apache-2.0; no GPL), screens and rules, and small tasks in order,
each with acceptance criteria and one test that proves it. Rozi writes the sell-ready list, safety rules, hand-back and start prompt.
No links, emails, phone numbers or secrets. Return JSON only.`;

const planText = (p: NonNullable<ReturnType<ReturnType<typeof ideas>["view"]>["plan"]>) =>
	JSON.stringify({ summary: p.body.summary, buyer: p.body.buyer, offer: p.body.offer, steps: p.body.steps, sizeHours: p.body.sizeHours, needs: p.body.needs }, null, 1);

export async function makeBuild(buildId: string): Promise<BuildView> {
	const r = builds().request(buildId);
	const v = ideas().view(r.ideaId);
	const p = v.plan;
	// Both approvals must still hold for this exact plan version (the build row was made under them).
	if (v.status !== "approved" || !p || p.status !== "approved" || p.id !== r.planId || p.version !== r.planVersion || v.build?.id !== buildId) throw new BuildError("The idea and this plan version must still be approved.");
	const refused = refusalText(`${v.title}\n${v.summary}\n${p.body.offer}`);
	if (refused) throw new BuildError(refused);
	const old = builds().outputOf(buildId);
	if (old && (old.status === "approved" || old.status === "exported")) throw new BuildError("This brief is approved already. Rozi does not write over it.");
	skills ??= createSkillStore(join(app.getAppPath(), "skills"));
	const code = randomBytes(9).toString("base64url");
	const idea = wrapUntrusted(`${v.title}\n${v.summary}`, "idea", code);
	const by = slotName();
	const id = randomUUID();
	const slug = slugOf(v.title, id);
	const dir = outputDir({ slug, kind: r.path === "builder" ? "files" : "brief" });

	if (r.path === "builder") {
		const res = await directAgentCall((signal) =>
			ai().generateChecked<BuilderOut>(
				{
					system: `${skills!.systemFor("builder", BUILDER_SYSTEM, ["frontend-design"])}\n\n${untrustedRules(code)}`,
					prompt: `Approved plan (v${p.version}):\n${planText(p)}\n\nIdea:\n${idea}\n\nReturn JSON: {"name" (3 to 60 characters), "summary" (10 to 400), "files": [{"path", "content"}] (1 to 12 files, each up to 60000 characters, 150000 together), "ownerSteps": [{"what", "command" or null}] (up to 8)}.`,
					check: (reply) => {
						let o: BuilderOut;
						try {
							o = BuilderOut.parse(extractJson(reply.text));
						} catch (e) {
							return { ok: false, problems: [`Return JSON only with name, summary, files and ownerSteps. ${shapeIssues(e)}`] };
						}
						const c = checkBuilderOut(o);
						const s = scanFiles(Object.fromEntries(o.files.map((f) => [f.path, f.content])));
						const problems = [...c.problems, ...s.problems];
						return problems.length ? { ok: false, problems } : { ok: true, value: o };
					},
					repair: (problems) => `Rozi checked your files and found problems:\n${problems.map((x) => `- ${x}`).join("\n")}\nWrite the whole JSON again with these fixed.`,
					maxRepairs: 2,
					failure: (tries, problems) => `Nothing was saved: after ${tries} tries the files still had problems: ${problems.slice(0, 3).join(" ")}`,
				},
				{ slot: "main", purpose: "agent.builder", abortSignal: signal },
			),
		);
		const files = writeOutput(dir, res.value.files);
		builds().add({ id, buildId, kind: "files", slug, body: { name: res.value.name, summary: res.value.summary, ownerSteps: res.value.ownerSteps }, files, filesHash: setHash(files), by });
		activity().add({ actor: "builder", kind: "run", ref: buildId, outcome: "ok", summary: `Builder: wrote ${files.length} file(s) for "${v.title}" in projects/${slug}. Nothing was run.` });
		return view(buildId);
	}

	const evidence = v.evidence.filter((e) => !e.blocked && e.url && /^https:\/\//.test(e.url)).map((e) => e.url!).slice(0, 10);
	const res = await directAgentCall((signal) =>
		ai().generateChecked<BriefOut>(
			{
				system: `${BRIEF_SYSTEM}\n\n${untrustedRules(code)}`,
				prompt: `Approved plan (v${p.version}):\n${planText(p)}\n\nIdea:\n${idea}\n\nReturn JSON: {"goal": {"what", "forWhom"}, "design": {"parts": [{"name", "job"}] (2 to 10), "connections", "data": [{"name", "fields": []}], "mermaid"}, "tech": [{"name", "version", "license", "why"}] (1 to 12), "screens": [{"name", "purpose", "fields": [], "actions": [] (1 to 10), "errors": []}] (1 to 12), "tasks": [{"title", "details", "criteria": [] (1 to 10 per task, never more), "test"}] (3 to 25)}.`,
				check: (reply) => {
					let b: BriefOut;
					try {
						b = BriefOut.parse(extractJson(reply.text));
					} catch (e) {
						return { ok: false, problems: [`Return JSON only with goal, design, tech, screens and tasks. ${shapeIssues(e)}`] };
					}
					const c = checkBriefOut(b);
					const files = renderBrief({ app: v.title, b, price: p.body.price, evidence });
					const s = scanFiles(files);
					const problems = [...c.problems, ...s.problems, ...verifyBrief(files).problems];
					return problems.length ? { ok: false, problems } : { ok: true, value: b };
				},
				repair: (problems) => `Rozi checked your brief and found problems:\n${problems.map((x) => `- ${x}`).join("\n")}\nWrite the whole JSON again with these fixed.`,
				maxRepairs: 2,
				failure: (tries, problems) => `No brief was saved: after ${tries} tries it still had problems: ${problems.slice(0, 3).join(" ")}`,
			},
			{ slot: "main", purpose: "agent.builder", abortSignal: signal },
		),
	);
	const texts = renderBrief({ app: v.title, b: res.value, price: p.body.price, evidence });
	const files = writeOutput(
		dir,
		BRIEF_FILES.map((f) => ({ path: f, content: texts[f] })),
	);
	builds().add({ id, buildId, kind: "brief", slug, body: { name: v.title, summary: res.value.goal.what, brief: res.value }, files, filesHash: setHash(files), by });
	activity().add({ actor: "builder", kind: "run", ref: buildId, outcome: "ok", summary: `Builder: wrote the build brief for "${v.title}" in projects/${slug}. It waits for your approval before export.` });
	return view(buildId);
}

// ---------- the owner's approval and the export (TASK-186) ----------
function checkNow(o: OutputRow) {
	const now = readOutput(o);
	if (now.files.some((f) => f.size === 0)) throw new BuildError("A brief file is missing or empty. Make the brief again.");
	const s = scanFiles(now.texts);
	if (!s.ok) throw new BuildError(`The safety scan found ${s.problems.length} problem(s): ${s.problems.slice(0, 3).join(" ")} Fix the files, then try again.`);
	const v = verifyBrief(now.texts);
	if (!v.ok) throw new BuildError(`The Verifier check failed: ${v.problems.slice(0, 3).join(" ")}`);
	return now;
}

export function approveBrief(outputId: string): BuildView {
	const o = builds().output(outputId);
	if (o.kind !== "brief" || o.status !== "draft") throw new BuildError("Only a brief that waits for approval can be approved.");
	const now = checkNow(o);
	builds().approve(o.id, now.files, setHash(now.files));
	activity().add({ actor: "owner", kind: "run", ref: o.buildId, outcome: "ok", summary: `Owner approved the build brief in projects/${o.slug}.` });
	return view(o.buildId);
}

export function exportBrief(outputId: string): BuildView {
	const o = builds().output(outputId);
	if (o.kind !== "brief") throw new BuildError("Only a build brief is exported.");
	if (o.status !== "approved") throw new BuildError("Approve the brief first. Nothing is exported without your approval.");
	const now = checkNow(o);
	if (setHash(now.files) !== o.approvedHash) {
		builds().unapprove(o.id);
		throw new BuildError("The brief files changed after you approved them. Read them again and approve again.");
	}
	const zipName = `${o.slug}-build-brief.zip`;
	const zip = makeZip(BRIEF_FILES.map((f) => ({ name: f, data: Buffer.from(now.texts[f] ?? "", "utf8") })));
	writeFileSync(join(appFolders().projects, o.slug, zipName), zip);
	builds().markExported(o.id, zipName);
	activity().add({ actor: "owner", kind: "run", ref: o.buildId, outcome: "ok", summary: `Exported the approved build brief as projects/${o.slug}/${zipName}.` });
	return view(o.buildId);
}

// ---------- reading and the locked page (TASK-146) ----------
const MAX_READ = 200_000;
function fileOf(outputId: string, path: string): { o: OutputRow; full: string } {
	const o = builds().output(outputId);
	const f = o.files.find((x) => x.path === path);
	if (!f) throw new BuildError("That file is not part of this build.");
	return { o, full: safeFile(outputDir(o), f.path, false) };
}

export function registerBuildsIpc(): void {
	handle(buildsChannels.list, () => builds().requests().map((r) => view(r.id)));
	handle(buildsChannels.make, ({ id }) => makeBuild(id));
	handle(buildsChannels.file, ({ id, path }) => {
		const text = readFileSync(fileOf(id, path).full, "utf8");
		return { text: text.slice(0, MAX_READ), cut: text.length > MAX_READ };
	});
	handle(buildsChannels.preview, async ({ id, path }) => {
		if (!/\.html$/i.test(path)) throw new BuildError("Only an HTML file has a page preview.");
		const html = readFileSync(fileOf(id, path).full, "utf8");
		const shot = await renderer().preview(html);
		return { dataUrl: `data:image/png;base64,${shot.bytes.toString("base64")}`, fullHeight: shot.fullHeight, cut: shot.fullHeight > shot.height, title: shot.title.slice(0, 200) };
	});
	handle(buildsChannels.approve, ({ id }) => approveBrief(id));
	handle(buildsChannels.export, ({ id }) => exportBrief(id));
	handle(buildsChannels.show, ({ id }) => {
		const o = builds().output(id);
		const dir = outputDir(o);
		statSync(dir);
		// Shows the folder in Explorer. Never shell.openPath or openExternal: that would run or open a file.
		shell.showItemInFolder(dir);
		return { ok: true as const };
	});
}
