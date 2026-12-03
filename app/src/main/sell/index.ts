import { randomBytes, randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { app, BrowserWindow, dialog } from "electron";
import { z } from "zod";
import { detectAppType, DOC_NAMES, FRAMEWORK_LABEL, type Framework, KIND_OF, MANIFEST_NAMES } from "@shared/sell/apptype";
import { InspectorOut, type SellAppView, sellChannels, sellEvents, type SellReport } from "@shared/ipc/sell";
import { activity } from "../activity";
import { ai } from "../ai";
import { extractJson } from "../ai/structured";
import { untrustedRules, wrapUntrusted } from "../agents/tools/untrusted";
import { db } from "../db/connection";
import { directAgentCall } from "../ideas/stopped";
import { handle } from "../ipc/register";
import { createFolderReader, type FolderListing, nodeReaderFs, type ReaderFs, removeSecrets } from "./reader";
import { type Answers, type AreaId, BUILD_STEPS, type BuildResult, computeChecklist, type FolderFacts, type Outside, type TestResult } from "@shared/sell/checklist";
import { slugOf } from "@shared/builds/build";
import { countryGate } from "@shared/ways/catalog";
import { appFolders } from "../app/folders";
import { repos } from "../db/repos";
import { gateSettings, ways } from "../ways";
import { readBuildFolder, readBuildLog, readTestLog } from "./build-check";
import { gatherFolderFacts } from "./facts";
import { makeSaleKit, sizeRoute } from "@shared/sell/salekit";
import { checkMarketing, codeFiles, landingPage, listingOf, type MarketingFacts, MarketingOut, outsideLoads } from "@shared/sell/marketing";
import { createSkillStore } from "../agents/skills";
import { descriptionHtml } from "@shared/listings/listing";
import { OWNER_CHOICES, STORE_CHOICES, type StoreChoice, storeChoiceOf } from "@shared/sell/store";
import { gumroadClient } from "../listings";
import { type GumroadProduct, GumroadUnsure, MAX_FILE_BYTES } from "../listings/gumroad";
import { renderFixBrief, verifyFixBrief } from "@shared/sell/fixbrief";
import { BRIEF_FILES } from "@shared/builds/build";
import { scanFiles } from "../builds/scan";
import { makeZip } from "../builds/zip";
import { noticesText, readKitFiles, readProductFile, sha256, writeKitFiles, writeNotices, writeZipNextTo } from "./notices";

/**
 * Sell My App intake (TASK-171..174, PLAN section 7b).
 * - Ask box (TASK-171): one model call reads the owner's request and may name a folder. Code accepts the guess only
 *   when it is written in the request and is a drive-letter path. Code opens the folder dialog at the guess; nothing is
 *   read before the owner picks a folder there. Cancel reads nothing. Agents never browse the disk.
 * - Detection (TASK-172): code, from the file list and manifests.
 * - App Inspector (TASK-174): one model call with no tools, routed as private data (paid Anthropic or OpenAI key,
 *   Ollama, or the subscription with training off). It gets the file tree, manifests and docs with secret values
 *   removed, never the whole code. Every file it cites must be in the folder list.
 */
export class SellError extends Error {}

const changed = () => {
	for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(sellEvents.changed);
	for (const f of sellListeners) f();
};

// ---- tests only (ROZI_TEST_HOOKS): a native dialog cannot be clicked by Playwright ----
let testDialog: { answer: string | null } | null = null;
const seen = { opened: 0, defaultPath: null as string | null, fsCalls: 0 };
export function setTestDialog(answer: string | null): void {
	testDialog = { answer };
}
export const testDialogSeen = () => ({ ...seen });
/** Every file system call of the reader is counted, so a check can prove nothing was read before the pick. */
const countingFs: ReaderFs = {
	readdir: (p) => (seen.fsCalls++, nodeReaderFs.readdir(p)),
	lstat: (p) => (seen.fsCalls++, nodeReaderFs.lstat(p)),
	realpath: (p) => (seen.fsCalls++, nodeReaderFs.realpath(p)),
	readFile: (p) => (seen.fsCalls++, nodeReaderFs.readFile(p)),
};
const readerFor = (folder: string) => createFolderReader(folder, countingFs);

async function pickFolder(defaultPath: string | null, title = "Confirm your app folder"): Promise<string | null> {
	seen.opened++;
	seen.defaultPath = defaultPath;
	if (testDialog) {
		const a = testDialog.answer;
		testDialog = null;
		return a;
	}
	const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
	const opts = { title, buttonLabel: "Use this folder", properties: ["openDirectory" as const], ...(defaultPath ? { defaultPath } : {}) };
	const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
	return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
}

/** A drive-letter path written in the request. No network paths, no "..". */
export function acceptGuess(request: string, guess: string | null): string | null {
	if (!guess) return null;
	const g = guess.trim().replace(/[\\/]+$/, "");
	if (!/^[A-Za-z]:[\\/][^<>"|?*]*$/.test(`${g}\\`) || /(^|[\\/])\.\.([\\/]|$)/.test(g) || g.length > 300) return null;
	return request.toLowerCase().includes(g.toLowerCase()) ? g : null;
}

const ASK_SYSTEM = `You read one request from the owner of Rozi, a Windows app. The owner wants to sell an app they made and may name the folder it is in.
Return JSON only: {"path": "<the folder path exactly as the owner wrote it>"} or {"path": null} when no Windows folder path is written. Do not guess or add to the path.`;

async function guessPath(text: string): Promise<string | null> {
	try {
		const r = await ai().generateChecked<string | null>(
			{
				system: ASK_SYSTEM,
				prompt: `Request: ${JSON.stringify(text)}`,
				check: (reply) => {
					try {
						const o = z.object({ path: z.string().max(300).nullable() }).parse(extractJson(reply.text));
						return { ok: true, value: acceptGuess(text, o.path) };
					} catch (e) {
						return { ok: false, problems: [`Return JSON only: {"path": ...}. ${String((e as Error).message).slice(0, 200)}`] };
					}
				},
				repair: (p) => `${p.join(" ")} Write the JSON again.`,
				maxRepairs: 1,
				failure: () => "No path.",
			},
			{ slot: "main", purpose: "sell.ask", maxOutputTokens: 200 },
		);
		return r.value;
	} catch {
		return null; // No model or no answer: the dialog opens without a guess.
	}
}

type Row = Record<string, unknown>;
const view = (r: Row): SellAppView => ({
	id: String(r.id),
	request: String(r.request),
	guessedPath: (r.guessed_path as string | null) ?? null,
	folder: String(r.folder),
	listing: JSON.parse(String(r.listing)),
	framework: (r.framework as Framework | null) ?? null,
	kind: (r.kind as SellAppView["kind"]) ?? null,
	detection: JSON.parse(String(r.detection)),
	typeBy: (r.type_by as SellAppView["typeBy"]) ?? null,
	report: r.report ? JSON.parse(String(r.report)) : null,
	inspectedBy: (r.inspected_by as string | null) ?? null,
	inspectedAt: (r.inspected_at as string | null) ?? null,
	createdAt: String(r.created_at),
	check: checkOf(String(r.id)),
	build: r.framework ? BUILD_STEPS[r.framework as Framework] : null,
	demandLinked: inputOf<{ sourceIds: string[] }>(String(r.id), "demand")?.sourceIds ?? [],
	kit: kitOf(String(r.id)),
	brief: briefOf(String(r.id)),
	marketing: marketingOf(String(r.id)),
	store: storeOf(String(r.id), (r.kind as SellAppView["kind"]) ?? null),
});
function kitOf(id: string): SellAppView["kit"] {
	const k = db().prepare("SELECT dir, body, created_at FROM sell_outputs WHERE app_id = ? AND kind = 'kit' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(id) as Row | undefined;
	return k ? { dir: String(k.dir), at: String(k.created_at), ...JSON.parse(String(k.body)) } : null;
}
function checkOf(id: string): SellAppView["check"] {
	const c = db().prepare("SELECT result, checked_at FROM sell_checks WHERE app_id = ?").get(id) as Row | undefined;
	return c ? { ...JSON.parse(String(c.result)), checkedAt: String(c.checked_at) } : null;
}
function inputOf<T>(id: string, kind: "build" | "tests" | "demand"): T | null {
	const r = db().prepare("SELECT payload FROM sell_inputs WHERE app_id = ? AND kind = ?").get(id, kind) as Row | undefined;
	return r ? (JSON.parse(String(r.payload)) as T) : null;
}
function setInput(id: string, kind: "build" | "tests" | "demand", payload: unknown, by: "owner" | "code") {
	db().prepare("INSERT INTO sell_inputs (app_id, kind, payload, set_by, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(app_id, kind) DO UPDATE SET payload = excluded.payload, set_by = excluded.set_by, at = excluded.at").run(id, kind, JSON.stringify(payload), by, new Date().toISOString());
}
export const sellApps = {
	list: () => (db().prepare("SELECT * FROM sell_apps ORDER BY created_at DESC, rowid DESC LIMIT 50").all() as Row[]).map(view),
	get(id: string): SellAppView {
		const r = db().prepare("SELECT * FROM sell_apps WHERE id = ?").get(id) as Row | undefined;
		if (!r) throw new SellError("No such app.");
		return view(r);
	},
};

const listingSummary = (l: FolderListing) => ({ files: l.files.length, secretNames: l.secretNames.slice(0, 50), skippedDirs: l.skippedDirs.slice(0, 50), links: l.links.slice(0, 50), truncated: l.truncated });
/** Manifests first, shallow ones first, so the cap keeps the ones that matter. */
const byDepth = (a: string, b: string) => a.split("/").length - b.split("/").length || a.localeCompare(b);

async function readManifests(reader: ReturnType<typeof readerFor>, files: string[], max = 20) {
	const texts: Record<string, string> = {};
	const secrets: string[] = [];
	for (const f of files.filter((x) => MANIFEST_NAMES.test(x) && x.split("/").length <= 3).sort(byDepth).slice(0, max)) {
		const t = await reader.readText(f);
		if (t === null) continue;
		const clean = removeSecrets(f, t.slice(0, 40_000));
		texts[f] = clean.text;
		secrets.push(...clean.found);
	}
	return { texts, secrets };
}

export async function ask(text: string): Promise<{ guess: string | null; app: SellAppView | null }> {
	const guess = await guessPath(text);
	const folder = await pickFolder(guess);
	if (!folder) return { guess, app: null };
	// The owner picked this folder in the dialog: only now is it read.
	const reader = readerFor(folder);
	const listing = await reader.list();
	const { texts } = await readManifests(reader, listing.files);
	const det = detectAppType(listing.files, texts);
	const id = randomUUID();
	const now = new Date().toISOString();
	db()
		.prepare("INSERT INTO sell_apps (id, request, guessed_path, folder, listing, framework, kind, detection, type_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
		.run(id, text, guess, folder, JSON.stringify(listingSummary(listing)), det.framework, det.kind, JSON.stringify(det), det.framework ? "code" : null, now, now);
	activity().add({ actor: "owner", kind: "run", ref: id, outcome: "ok", summary: `Picked an app folder for Sell My App: ${listing.files.length} files listed, ${listing.secretNames.length} secret file(s) not opened. Type: ${det.framework ?? "not known, Rozi asks you"}.` });
	changed();
	return { guess, app: sellApps.get(id) };
}

export function setType(id: string, framework: Framework): SellAppView {
	const a = sellApps.get(id);
	if (a.typeBy === "code") throw new SellError("Code found the type already.");
	db().prepare("UPDATE sell_apps SET framework = ?, kind = ?, type_by = 'owner', updated_at = ? WHERE id = ?").run(framework, KIND_OF[framework], new Date().toISOString(), id);
	changed();
	return sellApps.get(id);
}

const INSPECT_SYSTEM = `You are Rozi's App Inspector. The owner wants to sell an app they made. You get its file tree, its manifests and its docs.
You do not get the whole code, and you have no tools. Describe the app for a sale check:
- name and summary: what it does, from the docs and manifests. Plain words, no praise, no claims you cannot show.
- features: only features the listed files show. Each feature names 1 to 5 files from the file tree as its evidence.
- gaps: what looks missing or unclear for selling it (for example no README, no licence, no changelog, no install steps,
  no privacy text). Name the file when one is relevant, else null. This is an opinion; code checks the facts later.
Use file paths exactly as written in the tree. Return JSON only.`;

const MAX_DOC_CHARS = 12_000;
const MAX_TOTAL_CHARS = 120_000;
const MAX_TREE = 1500;
const MAX_TREE_CHARS = 40_000;

function versionOf(texts: Record<string, string>): string | null {
	for (const [f, t] of Object.entries(texts)) {
		const name = f.split("/").pop()!.toLowerCase();
		let m: RegExpExecArray | null = null;
		if (name === "package.json" || name === "tauri.conf.json") m = /"version"\s*:\s*"([^"]{1,40})"/.exec(t);
		else if (name === "pubspec.yaml") m = /^version:\s*([^\s#]{1,40})/m.exec(t);
		else if (name.endsWith(".csproj")) m = /<(?:Version|AssemblyVersion)>([^<]{1,40})</.exec(t);
		else if (name === "cargo.toml" || name === "pyproject.toml") m = /^version\s*=\s*"([^"]{1,40})"/m.exec(t);
		if (m) return m[1]!;
	}
	return null;
}

export async function inspect(id: string): Promise<SellAppView> {
	const a = sellApps.get(id);
	if (!a.framework) throw new SellError("Pick the app type first. Rozi does not guess it.");
	const reader = readerFor(a.folder);
	const listing = await reader.list();
	const all = new Set(listing.files);
	const { texts: allManifests, secrets } = await readManifests(reader, listing.files);
	// One budget for all text sent: the tree (at most MAX_TREE_CHARS), then manifests, then docs.
	const treeClean = removeSecrets("file tree", listing.files.slice(0, MAX_TREE).join("\n").slice(0, MAX_TREE_CHARS));
	secrets.push(...treeClean.found);
	let total = treeClean.text.length;
	const manifests: Record<string, string> = {};
	for (const [f, t] of Object.entries(allManifests)) {
		if (total >= MAX_TOTAL_CHARS) break;
		manifests[f] = t.slice(0, Math.min(MAX_DOC_CHARS, MAX_TOTAL_CHARS - total));
		total += manifests[f].length;
	}
	const docs: Record<string, string> = {};
	for (const f of listing.files.filter((x) => DOC_NAMES.test(x) && x.split("/").length <= 3).sort(byDepth).slice(0, 25)) {
		if (total >= MAX_TOTAL_CHARS) break;
		const t = await reader.readText(f);
		if (t === null) continue;
		const clean = removeSecrets(f, t.slice(0, Math.min(MAX_DOC_CHARS, MAX_TOTAL_CHARS - total)));
		docs[f] = clean.text;
		secrets.push(...clean.found);
		total += clean.text.length;
	}
	const parts = [
		`App type (found by code): ${a.framework} (${a.kind}).`,
		`File tree (${listing.files.length} files${listing.files.length > MAX_TREE ? `, first ${MAX_TREE} shown` : ""}; node_modules, .git, build output and secret files are left out):\n${treeClean.text}`,
		...Object.entries(manifests).map(([f, t]) => `--- manifest ${f} ---\n${t}`),
		...Object.entries(docs).map(([f, t]) => `--- doc ${f} ---\n${t}`),
	];
	const code = randomBytes(9).toString("base64url");
	const r = await directAgentCall((signal) =>
		ai().generateChecked<InspectorOut>(
			{
				system: `${INSPECT_SYSTEM}\n\n${untrustedRules(code)}`,
				prompt: `${wrapUntrusted(parts.join("\n\n"), "the owner's app folder", code)}\n\nReturn JSON: {"name", "summary", "audience" or null, "features": [{"what", "files": [...]}], "gaps": [{"what", "file" or null}]}.`,
				check: (reply) => {
					let o: InspectorOut;
					try {
						o = InspectorOut.parse(extractJson(reply.text));
					} catch (e) {
						return { ok: false, problems: [`Return JSON only in the asked shape. ${String((e as Error).message).slice(0, 400)}`] };
					}
					const cited = [...o.features.flatMap((f) => f.files), ...o.gaps.map((g) => g.file).filter((x): x is string => !!x)];
					const bad = [...new Set(cited.filter((f) => !all.has(f)))];
					return bad.length ? { ok: false, problems: bad.slice(0, 8).map((f) => `"${f}" is not in the file tree. Cite files exactly as written in the tree.`) } : { ok: true, value: o };
				},
				repair: (problems) => `Rozi checked your report and found problems:\n${problems.map((x) => `- ${x}`).join("\n")}\nWrite the whole JSON again with these fixed.`,
				maxRepairs: 2,
				failure: (tries, problems) => `The App Inspector's report did not pass after ${tries} tries: ${problems.slice(0, 3).join(" ")}`,
			},
			{ slot: "main", data: "private", purpose: "agent.app-inspector", abortSignal: signal, maxOutputTokens: 4000 },
		),
	);
	const s = ai().describeSlot("main");
	const report: SellReport = {
		...r.value,
		facts: {
			files: listing.files.length,
			sentFiles: [...Object.keys(manifests), ...Object.keys(docs)],
			docs: listing.files.filter((x) => DOC_NAMES.test(x)).slice(0, 50),
			manifests: Object.keys(manifests),
			version: versionOf(manifests),
			secretNames: listing.secretNames.slice(0, 50),
			secretsRemoved: [...new Set(secrets)].slice(0, 50),
			truncated: listing.truncated || listing.files.length > MAX_TREE,
		},
	};
	const now = new Date().toISOString();
	db().prepare("UPDATE sell_apps SET report = ?, inspected_by = ?, inspected_at = ?, listing = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(report), `${s.providerName} (${s.modelId})`, now, JSON.stringify(listingSummary(listing)), now, id);
	activity().add({ actor: "app-inspector", kind: "run", ref: id, outcome: "ok", summary: `App Inspector: read the tree, ${report.facts.manifests.length} manifest(s) and ${Object.keys(docs).length} doc(s) of "${report.name}"; ${report.features.length} feature(s), ${report.gaps.length} gap(s). Secret values removed before reading: ${report.facts.secretsRemoved.length}.` });
	changed();
	return sellApps.get(id);
}

// ---- Readiness checklist (TASK-175..179) ----

function outsideFacts(id: string, deps: FolderFacts["deps"], appName: string): Outside {
	const pol = ways()
		.policyChecks("gumroad", 10)
		.find((c) => c.kind === "check");
	const way = ways().get("gumroad");
	const gate = way ? countryGate(way, gateSettings()) : null;
	const linked = inputOf<{ sourceIds: string[] }>(id, "demand")?.sourceIds ?? [];
	const urls = linked.length
		? (db()
				.prepare(`SELECT url FROM evidence_sources WHERE url IS NOT NULL AND id IN (${linked.map(() => "?").join(", ")})`)
				.all(...linked) as { url: string }[]).map((r) => r.url)
		: [];
	let notices: string | null = null;
	// A failed write leaves the notices part not passed; it never stops the Re-check.
	if (deps.source)
		try {
			notices = writeNotices(appFolders().projects, slugOf(appName, id), appName, deps, sellApps.get(id).folder);
		} catch (e) {
			console.warn("Sell My App: notices file not written:", e instanceof Error ? e.message : String(e));
		}
	return {
		policy: pol ? { outcome: pol.outcome, summary: pol.summary, at: pol.at } : null,
		payout: gate ? { ok: gate.shows && gate.canEnable, reason: gate.shows && gate.canEnable ? `Gumroad pays out in ${gateSettings().country}: ${gate.status}` : gate.reason ?? "Gumroad does not pay out here." } : { ok: false, reason: "The Gumroad way is missing." },
		demand: { urls },
		build: inputOf<BuildResult>(id, "build"),
		tests: inputOf<TestResult>(id, "tests"),
		notices,
	};
}

/** The AI's gaps are shown as opinion next to the area they are about. They never change a status. */
function aiNotesOf(report: SellAppView["report"]): Partial<Record<AreaId, string>> {
	const out: Partial<Record<AreaId, string>> = {};
	for (const g of report?.gaps ?? []) {
		const t = g.what;
		const area: AreaId = /privacy|data|telemetry/i.test(t) ? "privacy" : /eula|licen[cs]e|terms/i.test(t) ? "sale-license" : /changelog|version|update/i.test(t) ? "updates" : /install|setup|system req/i.test(t) ? "install" : /refund/i.test(t) ? "refund-terms" : "help";
		out[area] = out[area] ? `${out[area]} ${t}.` : `${t}.`;
	}
	return out;
}

const answersOf = (id: string): Answers => Object.fromEntries((db().prepare("SELECT part_id, value, evidence_hash FROM sell_answers WHERE app_id = ?").all(id) as Row[]).map((r) => [String(r.part_id), { value: String(r.value), hash: String(r.evidence_hash) }]));
const nameOf = (a: SellAppView) => a.report?.name ?? a.folder.split(/[\\/]/).pop() ?? "app";

/** Re-check: reads the folder again (read only) and computes every part. */
async function checkNow(id: string) {
	const a = sellApps.get(id);
	if (!a.framework || !a.kind) throw new SellError("Pick the app type first. Rozi does not guess it.");
	const facts = await gatherFolderFacts(readerFor(a.folder), a.framework, a.kind);
	const name = nameOf(a);
	const outside = outsideFacts(id, facts.deps, name);
	const result = computeChecklist(facts, answersOf(id), outside, aiNotesOf(a.report));
	return { a, facts, name, outside, result };
}

export async function recheck(id: string): Promise<SellAppView> {
	const { name, result } = await checkNow(id);
	const now = new Date().toISOString();
	db()
		.prepare("INSERT INTO sell_checks (app_id, verdict, result, checked_by, checked_at) VALUES (?, ?, ?, 'code', ?) ON CONFLICT(app_id) DO UPDATE SET verdict = excluded.verdict, result = excluded.result, checked_at = excluded.checked_at")
		.run(id, result.verdict, JSON.stringify(result), now);
	const counts = result.areas.reduce<Record<string, number>>((m, x) => ((m[x.status] = (m[x.status] ?? 0) + 1), m), {});
	activity().add({ actor: "rozi", kind: "run", ref: id, outcome: "ok", summary: `Sell My App re-check of "${name}": ${result.verdict === "ready" ? "Ready" : result.verdict === "almost" ? "Almost (only your answers left)" : "Not ready"}. Areas: ${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(", ")}.` });
	changed();
	return sellApps.get(id);
}

/** Only owner parts, only as the owner. The evidence hash must be the one shown now. */
export async function answer(id: string, partId: string, value: string, hash: string): Promise<SellAppView> {
	const a = sellApps.get(id);
	const part = a.check?.areas.flatMap((x) => x.parts).find((p) => p.id === partId);
	if (!part) throw new SellError("Press Re-check first.");
	if (part.by !== "owner" || !part.ask) throw new SellError("Code decides this part. Fix the cause and press Re-check.");
	if (part.ask.hash !== hash) throw new SellError("The facts changed. Read the question again.");
	if (part.ask.options && !part.ask.options.some((o) => o.value === value)) throw new SellError("Pick one of the answers.");
	db()
		.prepare("INSERT INTO sell_answers (app_id, part_id, value, evidence_hash, set_by, answered_at) VALUES (?, ?, ?, ?, 'owner', ?) ON CONFLICT(app_id, part_id) DO UPDATE SET value = excluded.value, evidence_hash = excluded.evidence_hash, answered_at = excluded.answered_at")
		.run(id, partId, value, hash, new Date().toISOString());
	activity().add({ actor: "owner", kind: "answer", ref: id, outcome: "ok", summary: `Sell My App: answered "${part.label}": ${value}.` });
	return recheck(id);
}

/** The fix kit (TASK-178): drafts and small patches in projects/<slug>/sale-kit, never in the app folder. */
export async function fixKit(id: string): Promise<SellAppView> {
	const { a, facts, name, result } = await checkNow(id);
	let pkg: string | null = null;
	if (facts.files.includes("package.json")) {
		const r = readerFor(a.folder);
		await r.list();
		pkg = await r.readText("package.json");
	}
	const codeStyle = facts.files.some((f) => /(^|\/)tsconfig\.json$/i.test(f)) ? "ts" : pkg && /"type"\s*:\s*"module"/.test(pkg) ? "esm" : "cjs";
	const kit = makeSaleKit({
		appName: name,
		facts,
		areas: result.areas,
		summary: a.report?.summary ?? null,
		features: (a.report?.features ?? []).map((x) => x.what),
		refund: answersOf(id)["refund-rule"]?.value ?? null,
		codeStyle,
		notices: facts.deps.source ? noticesText(name, facts.deps) : null,
	});
	const last = db().prepare("SELECT files FROM sell_outputs WHERE app_id = ? AND kind = 'kit' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(id) as Row | undefined;
	const previous: Record<string, string> = Object.fromEntries(last ? (JSON.parse(String(last.files)) as { path: string; sha256: string }[]).map((x) => [x.path, x.sha256]) : []);
	const w = writeKitFiles(appFolders().projects, slugOf(name, id), "sale-kit", a.folder, kit.files, previous);
	// A kept file keeps the hash Rozi wrote before, so it stays kept until the owner deletes it.
	const files = [...w.written, ...w.kept.filter((p) => previous[p]).map((p) => ({ path: p, sha256: previous[p]! }))];
	const body = { files: kit.files.map((x) => ({ path: x.path, kind: x.kind, parts: x.parts })), kept: w.kept, code: kit.code, steps: kit.steps };
	db()
		.prepare("INSERT INTO sell_outputs (id, app_id, kind, dir, body, files, files_hash, created_by, created_at) VALUES (?, ?, 'kit', ?, ?, ?, ?, 'code', ?)")
		.run(randomUUID(), id, w.dir, JSON.stringify(body), JSON.stringify(files), sha256(JSON.stringify(files)), new Date().toISOString());
	activity().add({ actor: "rozi", kind: "run", ref: id, outcome: "ok", summary: `Sell My App fix kit for "${name}": ${w.written.length} file(s) written to ${w.dir}${w.kept.length ? `, ${w.kept.length} changed by you and kept` : ""}. The app folder was not changed.` });
	changed();
	return sellApps.get(id);
}

// ---- Fix brief (TASK-187) ----

type OutRow = { id: string; dir: string; files: { path: string; sha256: string }[]; body: { gaps: string[] }; status: string; approvedHash: string | null; zipName: string | null };
function briefRow(id: string): OutRow | null {
	const r = db().prepare("SELECT * FROM sell_outputs WHERE app_id = ? AND kind = 'brief' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(id) as Row | undefined;
	return r ? { id: String(r.id), dir: String(r.dir), files: JSON.parse(String(r.files)), body: JSON.parse(String(r.body)), status: String(r.status), approvedHash: (r.approved_hash as string | null) ?? null, zipName: (r.zip_name as string | null) ?? null } : null;
}
function briefOf(id: string): SellAppView["brief"] {
	const b = briefRow(id);
	return b ? { id: b.id, dir: b.dir, status: b.status as "draft", gaps: b.body.gaps, files: b.files.map((f) => f.path), zipName: b.zipName } : null;
}
/** Reads the brief files on disk and runs the safety scan and the fix brief check. */
function briefNow(b: OutRow) {
	const texts = readKitFiles(b.dir, b.files.map((f) => f.path));
	if (Object.values(texts).some((t) => !t)) throw new SellError("A brief file is missing or empty. Make the fix brief again.");
	const s = scanFiles(texts);
	if (!s.ok) throw new SellError(`The safety scan found ${s.problems.length} problem(s): ${s.problems.slice(0, 3).join(" ")} Fix the files, then try again.`);
	const v = verifyFixBrief(texts, b.body.gaps);
	if (!v.ok) throw new SellError(`The fix brief check failed: ${v.problems.slice(0, 3).join(" ")}`);
	const files = BRIEF_FILES.map((p) => ({ path: p, sha256: sha256(texts[p]!) }));
	return { texts, hash: sha256(JSON.stringify(files)) };
}

export async function makeFixBrief(id: string): Promise<SellAppView> {
	const { a, facts, name, result } = await checkNow(id);
	const open = result.areas.flatMap((x) => x.parts).filter((p) => p.status !== "pass");
	const code = sizeRoute(facts, open);
	if (code.route !== "brief") throw new SellError(code.route === "patch" ? "The code gaps are small: the fix kit has patches for them." : "No code gap needs a fix brief.");
	const gaps = open.filter((p) => code.parts.includes(p.id));
	const texts = renderFixBrief({ appName: name, summary: a.report?.summary ?? null, facts, gaps });
	const old = briefRow(id);
	const previous: Record<string, string> = Object.fromEntries((old?.files ?? []).map((f) => [f.path, f.sha256]));
	const w = writeKitFiles(appFolders().projects, slugOf(name, id), "fix-brief", a.folder, BRIEF_FILES.map((p) => ({ path: p, content: texts[p] })), previous);
	if (w.kept.length) throw new SellError(`You changed ${w.kept.join(", ")} in ${w.dir}. Rozi does not overwrite your changes. Move them away, then make the fix brief again.`);
	if (old && old.status !== "replaced") db().prepare("UPDATE sell_outputs SET status = 'replaced' WHERE id = ?").run(old.id);
	const files = w.written;
	db()
		.prepare("INSERT INTO sell_outputs (id, app_id, kind, dir, body, files, files_hash, created_by, created_at) VALUES (?, ?, 'brief', ?, ?, ?, ?, 'code', ?)")
		.run(randomUUID(), id, w.dir, JSON.stringify({ gaps: gaps.map((g) => g.id), hours: code.hours }), JSON.stringify(files), sha256(JSON.stringify(files)), new Date().toISOString());
	activity().add({ actor: "rozi", kind: "run", ref: id, outcome: "ok", summary: `Sell My App fix brief for "${name}" (${gaps.map((g) => g.id).join(", ")}, about ${code.hours} hours) in ${w.dir}. It waits for your approval before export.` });
	changed();
	return sellApps.get(id);
}

export function approveFixBrief(id: string): SellAppView {
	const b = briefRow(id);
	if (!b || b.status !== "draft") throw new SellError("Only a fix brief that waits for approval can be approved.");
	const now = briefNow(b);
	if (now.hash !== sha256(JSON.stringify(b.files))) throw new SellError("The fix brief files changed after Rozi wrote them. Make the fix brief again.");
	db().prepare("UPDATE sell_outputs SET status = 'approved', approved_hash = ?, approved_at = ? WHERE id = ?").run(now.hash, new Date().toISOString(), b.id);
	activity().add({ actor: "owner", kind: "run", ref: id, outcome: "ok", summary: `Owner approved the fix brief in ${b.dir}.` });
	changed();
	return sellApps.get(id);
}

export function exportFixBrief(id: string): SellAppView {
	const b = briefRow(id);
	if (!b || b.status !== "approved") throw new SellError("Approve the fix brief first. Nothing is exported without your approval.");
	const now = briefNow(b);
	if (now.hash !== b.approvedHash) {
		db().prepare("UPDATE sell_outputs SET status = 'draft', approved_hash = NULL, approved_at = NULL WHERE id = ?").run(b.id);
		changed();
		throw new SellError("The fix brief files changed after you approved them. Nothing was exported. Put the files back, or make the fix brief again, then approve again.");
	}
	const slug = b.dir.split(/[\\/]/).slice(-2, -1)[0] ?? "app";
	const zipName = `${slug}-fix-brief.zip`;
	writeZipNextTo(b.dir, zipName, makeZip(BRIEF_FILES.map((f) => ({ name: f, data: Buffer.from(now.texts[f] ?? "", "utf8") }))));
	db().prepare("UPDATE sell_outputs SET status = 'exported', exported_at = ?, zip_name = ? WHERE id = ?").run(new Date().toISOString(), zipName, b.id);
	activity().add({ actor: "owner", kind: "run", ref: id, outcome: "ok", summary: `Exported the approved fix brief as ${zipName}.` });
	changed();
	return sellApps.get(id);
}

/** Hand-back: the owner applied the brief. Re-check reads the same folder again (read only). */
export async function handBack(id: string): Promise<SellAppView> {
	const b = briefRow(id);
	if (!b) throw new SellError("There is no fix brief for this app.");
	activity().add({ actor: "owner", kind: "run", ref: id, outcome: "ok", summary: "Owner handed the app back after the fix brief. Rozi re-checks the same folder, read only." });
	return recheck(id);
}

// ---- Marketing kit (TASK-180) ----

let skills: ReturnType<typeof createSkillStore> | null = null;

const MARKETING_SYSTEM = `You are Rozi's Creator. You write the marketing words for an app the owner made and wants to sell.
You have no tools. Follow the copywriting, product-marketing, social, humanizer and pricing skills.
Facts come ONLY from the numbered feature list, the name and the summary. Every claim and every screenshot names the
ONE feature it is about, by its number, and says only what that feature does, in its words. No reviews, user counts,
results, sizes or other numbers the facts do not give. No links. No prices in the text: price ideas go only in
priceIdeas. The owner posts every post by hand, once, only where it is allowed: no spam, no "forward this".
Return JSON only.`;

type MkRow = { id: string; dir: string; body: MarketingOut; files: { path: string; sha256: string }[]; filesHash: string; status: string; writtenBy: string; createdAt: string };
function marketingRow(id: string): MkRow | null {
	const r = db().prepare("SELECT * FROM sell_marketing WHERE app_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(id) as Row | undefined;
	return r ? { id: String(r.id), dir: String(r.dir), body: JSON.parse(String(r.body)), files: JSON.parse(String(r.files)), filesHash: String(r.files_hash), status: String(r.status), writtenBy: String(r.written_by), createdAt: String(r.created_at) } : null;
}
function marketingOf(id: string): SellAppView["marketing"] {
	const m = marketingRow(id);
	return m ? { id: m.id, dir: m.dir, status: m.status as "draft", files: m.files.map((f) => f.path), writtenBy: m.writtenBy, at: m.createdAt, name: m.body.name, priceIdeas: m.body.priceIdeas } : null;
}

/** The facts the marketing words may use: only Inspector features whose cited files are still in the folder. */
function marketingFacts(a: SellAppView, facts: FolderFacts, name: string): MarketingFacts {
	if (!a.report) throw new SellError("Press Inspect first: the marketing kit uses only the features the App Inspector found.");
	const have = new Set(facts.files);
	const features = a.report.features.filter((f) => f.files.every((x) => have.has(x))).map((f) => f.what);
	if (!features.length) throw new SellError("The files behind the Inspector's features are gone. Press Inspect again.");
	return { name, summary: a.report.summary, features, version: facts.version, refund: answersOf(a.id)["refund-rule"]?.value ?? null };
}

const MK_FILES = ["LANDING.html", "LISTING.md", "PRICES.md", "FAQ.md", "POSTS.md", "SCREENSHOTS.md", "LAUNCH-CHECKLIST.md", "SUPPORT-FACTS.md"] as const;
function marketingFiles(m: MarketingOut, f: MarketingFacts): { path: string; content: string }[] {
	const l = listingOf(m);
	const cf = codeFiles(f);
	const text: Record<(typeof MK_FILES)[number], string> = {
		"LANDING.html": landingPage(m, f),
		"LISTING.md": `# Store listing\n\n**Name:** ${l.name}\n\n**Summary:** ${l.summary}\n\n${l.description}\n\n**Tags:** ${l.tags.join(", ")}\n`,
		"PRICES.md": `# Price ideas\n\nYou pick the price. Rozi does not set it.\n\n${m.priceIdeas.map((p) => `- $${p.amountUsd}: ${p.why}`).join("\n")}\n`,
		"FAQ.md": `# FAQ\n\n${m.faq.map((q) => `## ${q.q}\n\n${q.a}\n`).join("\n")}`,
		"POSTS.md": `# Posts (you post each one by hand, once)\n\n## WhatsApp Status\n\n${m.posts.whatsappStatus}\n\n## LinkedIn\n\n${m.posts.linkedin}\n\n## A group (only if its rules allow it)\n\n${m.posts.group}\n`,
		"SCREENSHOTS.md": `# Screenshots to take\n\n${m.screenshots.map((s) => `- ${s.what} (feature: ${f.features[s.feature - 1]})`).join("\n")}\n`,
		"LAUNCH-CHECKLIST.md": cf.launch,
		"SUPPORT-FACTS.md": cf.support,
	};
	return MK_FILES.map((p) => ({ path: p, content: text[p] }));
}

export async function makeMarketing(id: string): Promise<SellAppView> {
	const { a, facts, name, result } = await checkNow(id);
	if (result.verdict !== "ready") throw new SellError("The marketing kit is made only for a Ready app. Fix the open parts and press Re-check.");
	const mf = marketingFacts(a, facts, name);
	skills ??= createSkillStore(join(app.getAppPath(), "skills"));
	const code = randomBytes(9).toString("base64url");
	const s = ai().describeSlot("main");
	const appText = [`Name: ${mf.name}`, `Summary: ${mf.summary ?? "(none)"}`, `Type: ${a.framework ? FRAMEWORK_LABEL[a.framework as Framework] : "app"}`, "Features:", ...mf.features.map((x, i) => `${i + 1}. ${x}`)].join("\n");
	const r = await directAgentCall((signal) =>
		ai().generateChecked<MarketingOut>(
			{
				system: `${skills!.systemFor("creator", MARKETING_SYSTEM, ["copywriting", "product-marketing", "social", "humanizer", "pricing"])}\n\n${untrustedRules(code)}`,
				prompt: `${wrapUntrusted(appText, "the App Inspector's report of the owner's app", code)}\n\nVersion: ${mf.version ?? "not given"}. Refund rule: ${mf.refund ?? "not given"}.\n\nReturn JSON: {"name", "summary", "intro", "claims": [{"text", "feature": number}] (2 to 8), "tags": [...] (1 to 5, lower case), "priceIdeas": [{"amountUsd", "why"}] (1 to 3), "faq": [{"q", "a"}] (3 to 8), "posts": {"whatsappStatus", "linkedin", "group"}, "screenshots": [{"what", "feature": number}] (2 to 8), "page": {"headline", "subhead", "cta"}}.`,
				check: (reply) => {
					let o: MarketingOut;
					try {
						o = MarketingOut.parse(extractJson(reply.text));
					} catch (e) {
						return { ok: false, problems: [`Return JSON only in the asked shape. ${String((e as Error).message).slice(0, 400)}`] };
					}
					const c = checkMarketing(o, mf);
					return c.ok ? { ok: true, value: o } : { ok: false, problems: c.problems };
				},
				repair: (problems) => `Rozi checked your words and found problems:\n${problems.map((x) => `- ${x}`).join("\n")}\nWrite the whole JSON again with these fixed.`,
				maxRepairs: 2,
				failure: (tries, problems) => `No marketing kit was made: after ${tries} tries the words still had problems: ${problems.slice(0, 3).join(" ")}`,
			},
			{ slot: "main", data: "private", purpose: "agent.creator", abortSignal: signal, maxOutputTokens: 6000 },
		),
	);
	const files = marketingFiles(r.value, mf);
	const loads = outsideLoads(files[0]!.content);
	if (loads.length) throw new SellError(`The landing page would load outside things (${loads.slice(0, 3).join(", ")}). No kit was made.`);
	const old = marketingRow(id);
	const previous: Record<string, string> = Object.fromEntries((old?.files ?? []).map((f) => [f.path, f.sha256]));
	const w = writeKitFiles(appFolders().projects, slugOf(name, id), "marketing-kit", a.folder, files, previous);
	if (w.kept.length) throw new SellError(`You changed ${w.kept.join(", ")} in ${w.dir}. Rozi does not overwrite your changes. Move them away, then make the kit again.`);
	if (old && old.status !== "replaced") db().prepare("UPDATE sell_marketing SET status = 'replaced' WHERE id = ?").run(old.id);
	db()
		.prepare("INSERT INTO sell_marketing (id, app_id, dir, body, files, files_hash, written_by, checked_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'code', ?)")
		.run(randomUUID(), id, w.dir, JSON.stringify(r.value), JSON.stringify(w.written), sha256(JSON.stringify(w.written)), `${s.providerName} (${s.modelId})`, new Date().toISOString());
	activity().add({ actor: "creator", kind: "run", ref: id, outcome: "ok", summary: `Creator: marketing kit for "${name}" (${r.value.claims.length} checked claims) in ${w.dir}. It waits for your approval.` });
	changed();
	return sellApps.get(id);
}

/** The owner approves the exact kit files. Ready is computed again; the files on disk must be the ones Rozi wrote. */
export async function approveMarketing(id: string): Promise<SellAppView> {
	const m = marketingRow(id);
	if (!m || m.status !== "draft") throw new SellError("Only a marketing kit that waits for approval can be approved.");
	const { result } = await checkNow(id);
	if (result.verdict !== "ready") throw new SellError("The app is not Ready any more. Fix the open parts, press Re-check, then make the kit again.");
	const texts = readKitFiles(m.dir, m.files.map((f) => f.path));
	const now = sha256(JSON.stringify(m.files.map((f) => ({ path: f.path, sha256: sha256(texts[f.path] ?? "") }))));
	if (now !== m.filesHash) throw new SellError("The kit files changed after Rozi wrote them. Make the marketing kit again.");
	if (outsideLoads(texts["LANDING.html"] ?? "").length) throw new SellError("The landing page loads outside things. Make the kit again.");
	db().prepare("UPDATE sell_marketing SET status = 'approved', approved_hash = ?, approved_at = ? WHERE id = ?").run(now, new Date().toISOString(), m.id);
	activity().add({ actor: "owner", kind: "run", ref: id, outcome: "ok", summary: `Owner approved the marketing kit in ${m.dir}.` });
	changed();
	return sellApps.get(id);
}

// ---- Store draft (TASK-181): from the approved marketing kit to an UNPUBLISHED Gumroad draft ----

function savedChoice(id: string): StoreChoice | null {
	const r = db().prepare("SELECT choice FROM sell_store_choice WHERE app_id = ?").get(id) as Row | undefined;
	return r ? (String(r.choice) as StoreChoice) : null;
}
type StoreRow = { id: string; appId: string; marketingId: string; name: string; priceCents: number; fileName: string; filePath: string; fileSize: number; fileSha256: string; status: string; storeId: string | null; storeUrl: string | null; error: string | null; pushedAt: string | null; createdAt: string };
const storeRowOf = (r: Row): StoreRow => ({
	id: String(r.id),
	appId: String(r.app_id),
	marketingId: String(r.marketing_id),
	name: String(r.name),
	priceCents: Number(r.price_cents),
	fileName: String(r.file_name),
	filePath: String(r.file_path),
	fileSize: Number(r.file_size),
	fileSha256: String(r.file_sha256),
	status: String(r.status),
	storeId: r.store_id == null ? null : String(r.store_id),
	storeUrl: r.store_url == null ? null : String(r.store_url),
	error: r.error == null ? null : String(r.error),
	pushedAt: r.pushed_at == null ? null : String(r.pushed_at),
	createdAt: String(r.created_at),
});
function storeRow(appId: string): StoreRow | null {
	const r = db().prepare("SELECT * FROM sell_store WHERE app_id = ? AND status <> 'replaced' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(appId) as Row | undefined;
	return r ? storeRowOf(r) : null;
}
function storeOf(id: string, kind: SellAppView["kind"]): SellAppView["store"] {
	const saved = savedChoice(id);
	const s = storeRow(id);
	return {
		choice: storeChoiceOf(kind, saved),
		options: kind ? OWNER_CHOICES[kind] : [],
		draft: s ? { status: s.status as "ready", name: s.name, priceCents: s.priceCents, fileName: s.fileName, fileSize: s.fileSize, storeUrl: s.storeUrl, error: s.error, onGumroad: !!s.storeId } : null,
	};
}
const storeSet = (rowId: string, sql: string, ...args: (string | number | null)[]) => db().prepare(`UPDATE sell_store SET ${sql}, updated_at = ? WHERE id = ?`).run(...args, new Date().toISOString(), rowId);

export function chooseStore(id: string, choice: StoreChoice): SellAppView {
	const a = sellApps.get(id);
	if (!a.kind || !OWNER_CHOICES[a.kind].includes(choice)) throw new SellError(a.kind === "desktop" ? "Desktop apps are sold on Gumroad. There is nothing to choose." : "Pick one of the choices shown for this app.");
	db()
		.prepare("INSERT INTO sell_store_choice (app_id, choice, decided_by, decided_at) VALUES (?, ?, 'owner', ?) ON CONFLICT(app_id) DO UPDATE SET choice = excluded.choice, decided_at = excluded.decided_at")
		.run(id, choice, new Date().toISOString());
	activity().add({ actor: "owner", kind: "run", ref: id, outcome: "ok", summary: `Store choice for "${nameOf(a)}": ${STORE_CHOICES[choice].label}.` });
	changed();
	return sellApps.get(id);
}

/** The approved marketing kit, unchanged on disk. Else why not. */
function approvedKit(id: string): { m: MkRow; why: null } | { m: null; why: string } {
	const m = marketingRow(id);
	if (!m || m.status !== "approved") return { m: null, why: "Approve the marketing kit first. The store draft uses its checked words." };
	const texts = readKitFiles(m.dir, m.files.map((f) => f.path));
	const now = sha256(JSON.stringify(m.files.map((f) => ({ path: f.path, sha256: sha256(texts[f.path] ?? "") }))));
	if (now !== m.filesHash) return { m: null, why: "The marketing kit files changed after you approved them. Make the kit again and approve it." };
	return { m, why: null };
}

async function pickProductFile(): Promise<string | null> {
	seen.opened++;
	if (testDialog) {
		const a = testDialog.answer;
		testDialog = null;
		return a;
	}
	const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
	const opts = { title: "Pick the file buyers download", properties: ["openFile" as const] };
	const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
	return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
}

/** The owner picks the price and the file. Nothing goes to Gumroad here. */
export async function prepareStoreDraft(id: string, priceUsd: number): Promise<SellAppView> {
	const a = sellApps.get(id);
	const choice = storeChoiceOf(a.kind, savedChoice(id));
	if (!choice) throw new SellError("Choose where to sell this app first.");
	if (!STORE_CHOICES[choice].gumroad) throw new SellError(`You chose: ${STORE_CHOICES[choice].label}. Rozi makes store drafts only for Gumroad.`);
	const k = approvedKit(id);
	if (!k.m) throw new SellError(k.why);
	const cur = storeRow(id);
	if (cur && (cur.status === "pushed" || cur.status === "live")) throw new SellError("This app already has a Gumroad draft. Look at it on Gumroad.");
	if (cur?.storeId) throw new SellError('Gumroad already has (or may have) a product from an earlier try. Delete it on Gumroad, then press "I deleted it on Gumroad".');
	const path = await pickProductFile();
	if (!path) return sellApps.get(id);
	let pf: ReturnType<typeof readProductFile>;
	try {
		pf = readProductFile(path, MAX_FILE_BYTES);
	} catch (e) {
		throw new SellError((e as Error).message);
	}
	const now = new Date().toISOString();
	if (cur) db().prepare("UPDATE sell_store SET status = 'replaced', updated_at = ? WHERE id = ?").run(now, cur.id);
	db()
		.prepare("INSERT INTO sell_store (id, app_id, marketing_id, name, price_cents, file_name, file_path, file_size, file_sha256, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
		.run(randomUUID(), id, k.m.id, k.m.body.name, Math.round(priceUsd * 100), basename(pf.real), pf.real, pf.size, pf.sha256, now, now);
	changed();
	return sellApps.get(id);
}

/** Uploads the file and makes an UNPUBLISHED Gumroad draft. It reads the draft back; a live product is turned off. */
export async function pushStoreDraft(id: string): Promise<SellAppView> {
	const s = storeRow(id);
	if (!s || s.status !== "ready") throw new SellError("Pick the price and the file first.");
	if (s.storeId) throw new SellError("Gumroad already has (or may have) a product from this try. Look at your Gumroad products.");
	const { result } = await checkNow(id);
	if (result.verdict !== "ready") throw new SellError("The app is not Ready any more. Fix the open parts and press Re-check.");
	const k = approvedKit(id);
	if (!k.m) throw new SellError(k.why);
	if (k.m.id !== s.marketingId) throw new SellError("The marketing kit changed. Pick the price and the file again.");
	let bytes: Uint8Array;
	try {
		const pf = readProductFile(s.filePath, MAX_FILE_BYTES);
		if (pf.sha256 !== s.fileSha256) throw new Error("changed");
		bytes = pf.bytes;
	} catch {
		throw new SellError("The product file changed or is gone since you picked it. Pick it again.");
	}
	const l = listingOf(k.m.body);
	const fail = (msg: string): never => {
		storeSet(s.id, "status = 'failed', error = ?", msg);
		activity().add({ actor: "publisher", kind: "run", ref: id, outcome: "failed", summary: msg });
		changed();
		throw new SellError(msg);
	};
	const g = gumroadClient();
	let made: GumroadProduct;
	try {
		const fileUrl = await g.uploadFile(bytes, s.fileName);
		made = await g.createDraft({ name: l.name, summary: l.summary, descriptionHtml: descriptionHtml(l), priceCents: s.priceCents, tags: l.tags, fileUrl, fileName: s.fileName });
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		if (e instanceof GumroadUnsure) storeSet(s.id, "store_id = 'unknown'");
		return fail(`Publisher could not make the Gumroad draft: ${msg}`);
	}
	if (!made.id) {
		storeSet(s.id, "store_id = 'unknown'");
		return fail("Gumroad did not return a product id. A product may have been made: look in your Gumroad products.");
	}
	storeSet(s.id, "store_id = ?, store_url = ?", made.id, made.url);
	try {
		let back = await g.getProduct(made.id);
		if (back.published !== false) {
			await g.disable(made.id);
			back = await g.getProduct(made.id);
			if (back.published !== false) return fail(`Gumroad may show "${l.name}" as live, and Rozi could not turn it off. Unpublish it by hand on Gumroad.`);
		}
		const d = [back.name !== s.name ? "name" : "", back.priceCents !== s.priceCents ? "price" : "", back.fileCount !== null && back.fileCount !== 1 ? "files" : ""].filter(Boolean);
		if (d.length) return fail(`Gumroad's draft differs from what you picked (${d.join(", ")}). It stays unpublished. Delete it on Gumroad, then try again.`);
		storeSet(s.id, "status = 'pushed', store_url = ?, snapshot = ?, error = NULL, pushed_at = ?", back.url ?? made.url, JSON.stringify({ name: back.name, priceCents: back.priceCents, fileCount: back.fileCount ?? 1 }), new Date().toISOString());
	} catch (e) {
		if (e instanceof SellError) throw e;
		await g.disable(made.id).catch(() => undefined);
		return fail(`A product exists on Gumroad (id ${made.id}) but Rozi could not check it: ${e instanceof Error ? e.message : String(e)}. Rozi tried to keep it unpublished.`);
	}
	activity().add({ actor: "publisher", kind: "run", ref: id, outcome: "ok", summary: `Publisher: unpublished Gumroad draft "${s.name}" ($${(s.priceCents / 100).toFixed(2)}, file ${s.fileName}) from the approved marketing kit. Going live waits for your yes on Approvals.` });
	changed();
	return sellApps.get(id);
}

/** Drafts that wait for the owner's yes (shown with the Gumroad "Go live?" approvals). */
export function sellWaitingForLive() {
	return (db().prepare("SELECT * FROM sell_store WHERE status = 'pushed' ORDER BY pushed_at").all() as Row[]).map(storeRowOf);
}
export const isSellStoreRow = (rowId: string) => !!db().prepare("SELECT 1 FROM sell_store WHERE id = ?").get(rowId);

/** The owner said yes on the Approvals page. Nothing else calls this. The draft must still match. */
export async function sellGoLive(rowId: string): Promise<void> {
	const r = db().prepare("SELECT * FROM sell_store WHERE id = ?").get(rowId) as Row | undefined;
	if (!r) throw new SellError("No such store draft.");
	const s = storeRowOf(r);
	if (s.status !== "pushed" || !s.storeId) throw new SellError("Only a Gumroad draft can go live.");
	const k = approvedKit(s.appId);
	const no = (msg: string): never => {
		activity().add({ actor: "publisher", kind: "run", ref: s.appId, outcome: "failed", summary: msg });
		storeSet(s.id, "error = ?", msg);
		changed();
		throw new SellError(msg);
	};
	if (!k.m || k.m.id !== s.marketingId) return no(`${k.why ?? "The marketing kit changed."} Rozi did not publish "${s.name}".`);
	const { result } = await checkNow(s.appId);
	if (result.verdict !== "ready") return no(`"${s.name}" is not Ready any more. Fix the open parts and press Re-check. Rozi did not publish it.`);
	const g = gumroadClient();
	try {
		const now = await g.getProduct(s.storeId);
		if (now.name !== s.name || now.priceCents !== s.priceCents) return no(`"${s.name}" on Gumroad differs from what you approved. Rozi did not publish it.`);
		await g.enable(s.storeId);
		const after = await g.getProduct(s.storeId);
		if (after.published !== true) return no(`Gumroad did not confirm that "${s.name}" is live.`);
	} catch (e) {
		if (e instanceof SellError) throw e;
		return no(`Going live failed: ${e instanceof Error ? e.message : String(e)}`);
	}
	const t = new Date().toISOString();
	storeSet(s.id, "approved_at = ?", t);
	storeSet(s.id, "status = 'live', live_at = ?, error = NULL", t);
	activity().add({ actor: "publisher", kind: "run", ref: s.appId, outcome: "ok", summary: `Publisher: "${s.name}" is live on Gumroad after your yes.` });
	changed();
}
/** After a No: the owner asks for the go-live approval again. */
export function storeAskAgain(id: string): SellAppView {
	const s = storeRow(id);
	if (!s || s.status !== "declined") throw new SellError("Only a draft you said no to can be asked again.");
	storeSet(s.id, "status = 'pushed', error = NULL");
	changed();
	return sellApps.get(id);
}
/**
 * The owner deleted the Gumroad product by hand (after a failed or declined draft). Rozi cannot check that without a
 * call, so it is the owner's word, and it is logged. Then a new draft can be made.
 */
export function storeForget(id: string): SellAppView {
	const s = storeRow(id);
	if (!s || (s.status !== "failed" && s.status !== "declined")) throw new SellError("Only a failed draft, or one you said no to, can be cleared.");
	storeSet(s.id, "status = 'replaced'");
	activity().add({ actor: "owner", kind: "run", ref: id, outcome: "ok", summary: `Owner said the Gumroad product for "${s.name}"${s.storeId && s.storeId !== "unknown" ? ` (id ${s.storeId})` : ""} is deleted on Gumroad. Rozi cleared the draft.` });
	changed();
	return sellApps.get(id);
}
export function sellDecline(rowId: string): void {
	db().prepare("UPDATE sell_store SET status = 'declined', updated_at = ? WHERE id = ? AND status = 'pushed'").run(new Date().toISOString(), rowId);
	changed();
}

export async function buildFolder(id: string): Promise<SellAppView> {
	const a = sellApps.get(id);
	if (!a.kind) throw new SellError("Pick the app type first.");
	const folder = await pickFolder(a.folder, "Pick the build output folder");
	if (!folder) return a;
	setInput(id, "build", await readBuildFolder(folder, a.kind, countingFs), "code");
	return recheck(id);
}

export function demandOptions() {
	return (db().prepare("SELECT id, url, title, kind FROM evidence_sources WHERE url IS NOT NULL ORDER BY captured_at DESC LIMIT 200").all() as Row[]).map((r) => ({ id: String(r.id), url: String(r.url), title: (r.title as string | null) ?? null, kind: String(r.kind) }));
}

// ---- Needs You (TASK-182): owner questions from the last stored check. Never scans the folder. ----
const sellListeners: (() => void)[] = [];
export const onSellChanged = (f: () => void) => void sellListeners.push(f);
const DISMISSED = "sell.needsYou.dismissed";
export interface SellQuestions {
	appId: string;
	name: string;
	questions: string[];
	hash: string;
	checkedAt: string;
}
export function sellNeedsYou(): SellQuestions[] {
	const dismissed = (repos.settings.get<Record<string, string>>(DISMISSED) ?? {}) as Record<string, string>;
	return sellApps
		.list()
		.flatMap((a) => {
			const qs = (a.check?.areas ?? []).flatMap((x) => x.parts).filter((p) => p.by === "owner" && p.status === "needs-owner" && p.ask);
			if (!a.check || !qs.length) return [];
			const hash = sha256(qs.map((p) => `${p.id}:${p.ask!.hash}`).join("|")).slice(0, 16);
			if (dismissed[a.id] === hash) return [];
			return [{ appId: a.id, name: nameOf(a), questions: qs.map((p) => p.ask!.question), hash, checkedAt: a.check.checkedAt }];
		});
}
export function dismissSellNeedsYou(appId: string, hash: string): void {
	const d = { ...((repos.settings.get<Record<string, string>>(DISMISSED) ?? {}) as Record<string, string>), [appId]: hash };
	repos.settings.set(DISMISSED, d);
}

export function registerSellIpc(): void {
	handle(sellChannels.check, ({ id }) => recheck(id));
	handle(sellChannels.fixKit, ({ id }) => fixKit(id));
	handle(sellChannels.briefMake, ({ id }) => makeFixBrief(id));
	handle(sellChannels.briefApprove, ({ id }) => approveFixBrief(id));
	handle(sellChannels.briefExport, ({ id }) => exportFixBrief(id));
	handle(sellChannels.handBack, ({ id }) => handBack(id));
	handle(sellChannels.marketingMake, ({ id }) => makeMarketing(id));
	handle(sellChannels.marketingApprove, ({ id }) => approveMarketing(id));
	handle(sellChannels.storeChoose, ({ id, choice }) => chooseStore(id, choice));
	handle(sellChannels.storePrepare, ({ id, priceUsd }) => prepareStoreDraft(id, priceUsd));
	handle(sellChannels.storePush, ({ id }) => pushStoreDraft(id));
	handle(sellChannels.storeAskAgain, ({ id }) => storeAskAgain(id));
	handle(sellChannels.storeForget, ({ id }) => storeForget(id));
	handle(sellChannels.answer, ({ id, partId, value, hash }) => answer(id, partId, value, hash));
	handle(sellChannels.buildFolder, ({ id }) => buildFolder(id));
	handle(sellChannels.buildLog, ({ id, text }) => {
		sellApps.get(id);
		setInput(id, "build", readBuildLog(text), "code");
		return recheck(id);
	});
	handle(sellChannels.testLog, ({ id, text }) => {
		sellApps.get(id);
		setInput(id, "tests", readTestLog(text), "code");
		return recheck(id);
	});
	handle(sellChannels.demandOptions, () => demandOptions());
	handle(sellChannels.demandLink, ({ id, sourceIds }) => {
		sellApps.get(id);
		setInput(id, "demand", { sourceIds: [...new Set(sourceIds)] }, "owner");
		return recheck(id);
	});
	handle(sellChannels.list, () => sellApps.list());
	handle(sellChannels.ask, ({ text }) => ask(text));
	handle(sellChannels.setType, ({ id, framework }) => setType(id, framework));
	handle(sellChannels.inspect, ({ id }) => inspect(id));
}
