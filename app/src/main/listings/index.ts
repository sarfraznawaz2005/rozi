import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { app, BrowserWindow, dialog, shell } from "electron";
import { extractJson } from "../ai/structured";
import { type GumroadView, listingsChannels, listingsEvents } from "@shared/ipc/listings";
import { bannedOnGumroad, checkFreeItem, checkListing, creatorPlanView, FreeItemOut, ListingOut, priceCents, shareLink } from "@shared/listings/listing";
import { refusalText } from "@shared/orders/rules";
import { renderer } from "../render";
import { freeItemPage } from "./free-item";
import { quickGate } from "@shared/ways/quick-gate";
import { activity } from "../activity";
import { ai } from "../ai";
import { createSkillStore } from "../agents/skills";
import { untrustedRules, wrapUntrusted } from "../agents/tools/untrusted";
import { db } from "../db/connection";
import { repos } from "../db/repos";
import { ideaFacts, ideas } from "../ideas";
import { directAgentCall } from "../ideas/stopped";
import { handle } from "../ipc/register";
import { keystore } from "../security/safe-storage";
import { gateSettings, ways } from "../ways";
import { createGumroad, MAX_FILE_BYTES } from "./gumroad";
import { createPublisher, type Publisher } from "./publisher";
import { createListings, ListingError, type Listings } from "./store";

/**
 * Creator (TASK-141), Gumroad tools (TASK-142) and Publisher (TASK-143). See PLAN "Gumroad rules (TASK-003)".
 * The Creator is one model call with no tools, checked by code; the price comes from the approved plan.
 * The Publisher is plain code on Gumroad's REST API. Going live is an approval (source "publish").
 */

const listeners: (() => void)[] = [];
export const onListingsChanged = (f: () => void) => void listeners.push(f);
const changed = () => {
	for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(listingsEvents.changed);
	for (const f of listeners) f();
};

let store: Listings | null = null;
export function listings(): Listings {
	store ??= createListings({ getDb: db, onChange: changed });
	return store;
}

// ---------- the owner's Gumroad token: sealed like the search key, never sent to the page ----------
const TOKEN_KEY = "gumroad.token";
const b64 = { to: (u: Uint8Array) => Buffer.from(u).toString("base64"), from: (s: string) => new Uint8Array(Buffer.from(s, "base64")) };
let tokenLost = false;
async function token(): Promise<string> {
	const sealed = repos.settings.get<string>(TOKEN_KEY);
	if (!sealed) return "";
	try {
		const t = await keystore.open(b64.from(sealed));
		tokenLost = false;
		return t;
	} catch {
		tokenLost = true;
		throw new ListingError("Rozi could not open the saved Gumroad token. Enter it again in Settings, Gumroad.");
	}
}
const gumroadView = (): GumroadView => ({ hasToken: !!repos.settings.get<string>(TOKEN_KEY), tokenLost });

let testBase: string | undefined;
/** Tests only (ROZI_TEST_HOOKS): a loopback fake Gumroad. */
export function setTestGumroadBase(url: string | null): void {
	testBase = url ?? undefined;
	pub = null;
}

/** The Gumroad client with the owner's sealed token (also read-only use by the Accountant, TASK-149). */
export const gumroadClient = () => createGumroad({ token, ...(testBase ? { base: testBase } : {}) });

let pub: Publisher | null = null;
export function publisher(): Publisher {
	pub ??= createPublisher({
		listings: listings(),
		gumroad: gumroadClient,
		readFile: async (p) => new Uint8Array(await readFile(p)),
		log: (outcome, ref, summary) => activity().add({ actor: "publisher", kind: "run", ref, outcome, summary }),
		stillApproved,
	});
	return pub;
}

/** Sets the product file from a path main chose (the dialog, or a test hook). */
export async function setListingFile(id: string, path: string) {
	const s = await stat(path);
	if (!s.isFile()) throw new ListingError("Pick a file, not a folder.");
	if (s.size === 0) throw new ListingError("The file is empty.");
	if (s.size > MAX_FILE_BYTES) throw new ListingError("The file is bigger than 250 MB.");
	const bytes = await readFile(path);
	return listings().setFile(id, { name: basename(path), path, size: s.size, sha256: createHash("sha256").update(bytes).digest("hex") });
}

// ---------- the Creator ----------
const CREATOR_SYSTEM = `You are Rozi's Creator. You write one store listing for a small digital product the owner approved.
You have no tools. Follow the gumroad-listing skill exactly, then the copywriting, product-marketing and humanizer skills.
Use only the approved plan and the idea for facts. Rozi sets the price: never write a price. Return JSON only.`;

let skills: ReturnType<typeof createSkillStore> | null = null;

/** A zod error as short "field: problem" lines the model can act on. */
function shapeIssues(e: unknown): string {
	const issues = (e as { issues?: { path: PropertyKey[]; message: string }[] }).issues;
	if (!Array.isArray(issues)) return String((e as Error)?.message ?? e).slice(0, 300);
	return issues
		.slice(0, 6)
		.map((i) => `${i.path.map(String).join(".") || "reply"}: ${i.message}`)
		.join("; ");
}
const slotName = () => {
	const s = ai().describeSlot("main");
	return `${s.providerName} (${s.modelId})`;
};

export async function makeListing(ideaId: string) {
	const v = ideas().view(ideaId);
	const p = v.plan;
	if (v.status !== "approved" || !p || p.status !== "approved") throw new ListingError("A listing needs an approved idea and an approved plan.");
	const ideaText = `${v.title}\n${v.summary}`;
	const banned = bannedOnGumroad(`${ideaText}\n${p.body.summary}\n${p.body.offer}`);
	if (banned) throw new ListingError(`Rozi does not list this on Gumroad. ${banned}`);
	skills ??= createSkillStore(join(app.getAppPath(), "skills"));
	const code = randomBytes(9).toString("base64url");
	const quotes = v.evidence.map((e) => `- ${e.quote}`).join("\n");
	const by = slotName();
	const r = await directAgentCall((signal) =>
		ai().generateChecked<ListingOut>(
			{
				system: `${skills!.systemFor("creator", CREATOR_SYSTEM, ["gumroad-listing", "copywriting", "product-marketing", "humanizer"])}\n\n${untrustedRules(code)}`,
				prompt: `Approved plan (v${p.version}):\n${JSON.stringify(creatorPlanView(p.body), null, 1)}\n\nIdea: ${v.title}\n${v.summary}\n\nWhat buyers said (untrusted quotes, for their words only):\n${wrapUntrusted(quotes || "(none)", "buyer quotes", code)}\n\nReturn JSON: {"name", "summary", "description", "whatYouGet": [...], "tags": [...]}.`,
				check: (reply) => {
					let parsed: ListingOut;
					try {
						parsed = ListingOut.parse(extractJson(reply.text));
					} catch (e) {
						return { ok: false, problems: [`Return JSON only with name, summary, description (150 to 5000 characters), whatYouGet (2 to 8 lines) and tags (1 to 5, lower case). ${shapeIssues(e)}`] };
					}
					const c = checkListing(parsed, p.body, ideaText);
					return c.ok ? { ok: true, value: parsed } : { ok: false, problems: c.problems };
				},
				repair: (problems) => `Rozi checked your listing and found problems:\n${problems.map((x) => `- ${x}`).join("\n")}\nWrite the whole JSON again with these fixed.`,
				maxRepairs: 2,
				failure: (tries, problems) => `No listing was stored: after ${tries} tries it still had problems: ${problems.slice(0, 3).join(" ")}`,
			},
			{ slot: "main", purpose: "agent.creator", abortSignal: signal },
		),
	);
	const out = listings().add({ ideaId, planId: p.id, planVersion: p.version, body: r.value, priceCents: priceCents(p.body), by });
	activity().add({ actor: "creator", kind: "run", ref: out.id, outcome: "ok", summary: `Creator: listing "${r.value.name}" for "${v.title}" ($${p.body.price.amountUsd}, from plan v${p.version}). Pick the product file, then make the Gumroad draft.` });
	return out;
}

// ---------- the free item to share (TASK-148) ----------
const FREE_SYSTEM = `You are Rozi's Creator. You write one small FREE item the owner shares under their own name: a few
useful lines a reader can use today without buying anything, plus three short share texts. You have no tools.
Use only the approved plan and the idea for facts. No links, phone numbers, prices or selling words: Rozi adds one
product line itself. No chain messages: never ask people to forward or share it. Return JSON only.`;

export const freeDir = () => join(app.getPath("userData"), "free-items");

export async function makeFreeItem(listingId: string) {
	const l = listings().get(listingId);
	const v = ideas().view(l.ideaId);
	const p = v.plan;
	if (!p || p.id !== l.planId || p.status !== "approved" || v.status !== "approved") throw new ListingError("The listing's idea and plan must still be approved.");
	const ideaText = `${v.title}\n${v.summary}`;
	const refused = refusalText(`${ideaText}\n${p.body.offer}`);
	if (refused) throw new ListingError(refused);
	skills ??= createSkillStore(join(app.getAppPath(), "skills"));
	const code = randomBytes(9).toString("base64url");
	const by = slotName();
	const r = await directAgentCall((signal) =>
		ai().generateChecked<FreeItemOut>(
			{
				system: `${skills!.systemFor("creator", FREE_SYSTEM, ["copywriting", "social", "humanizer"])}\n\n${untrustedRules(code)}`,
				prompt: `Product: ${l.body.name}\n${l.body.summary}\n\nApproved plan (v${p.version}):\n${JSON.stringify(creatorPlanView(p.body), null, 1)}\n\nIdea: ${v.title}\n${v.summary}\n\nReturn JSON: {"title" (5 to 70 characters), "tips": [3 to 5 lines, each 10 to 140 characters], "statusText" (up to 200 characters), "contactMessage" (up to 300), "groupPost" (up to 400)}.`,
				check: (reply) => {
					let parsed: FreeItemOut;
					try {
						parsed = FreeItemOut.parse(extractJson(reply.text));
					} catch (e) {
						return { ok: false, problems: [`Return JSON only with title (5 to 70 characters), tips (3 to 5 lines, each 10 to 140 characters), statusText (up to 200), contactMessage (up to 300) and groupPost (up to 400). ${shapeIssues(e)}`] };
					}
					const c = checkFreeItem(parsed, p.body, ideaText);
					return c.ok ? { ok: true, value: parsed } : { ok: false, problems: c.problems };
				},
				repair: (problems) => `Rozi checked your free item and found problems:\n${problems.map((x) => `- ${x}`).join("\n")}\nWrite the whole JSON again with these fixed.`,
				maxRepairs: 2,
				failure: (tries, problems) => `No free item was stored: after ${tries} tries it still had problems: ${problems.slice(0, 3).join(" ")}`,
			},
			{ slot: "main", purpose: "agent.creator", abortSignal: signal },
		),
	);
	// Code writes the product line. The link only for a live listing on a Gumroad https page.
	const link = shareLink(l.status, l.storeUrl);
	const productLine = `From "${l.body.name}" ($${(l.priceCents / 100).toFixed(2)}).${link ? ` ${link}` : ""}`;
	const id = randomUUID();
	const imageName = `free-${id}.png`;
	const png = await renderer().png(freeItemPage({ title: r.value.title, tips: r.value.tips, productLine }));
	await mkdir(freeDir(), { recursive: true });
	await writeFile(join(freeDir(), imageName), png.bytes);
	const out = listings().addFreeItem({ id, listingId, body: r.value, productLine, link, imageName, by });
	activity().add({ actor: "creator", kind: "run", ref: listingId, outcome: "ok", summary: `Creator: free item "${r.value.title}" for "${l.body.name}". It waits for you to read it and share it by hand.` });
	return out;
}

async function freeImage(listingId: string): Promise<string | null> {
	const name = listings().imageNameOf(listingId);
	if (!name || !/^free-[0-9a-f-]{36}\.png$/.test(name)) return null;
	try {
		return `data:image/png;base64,${(await readFile(join(freeDir(), name))).toString("base64")}`;
	} catch {
		return null;
	}
}

/** The quick gate for this listing on Gumroad: the Gumroad way's facts plus the plan's numbers (ask first when it fails). */
function gumroadGate(listingId: string) {
	const l = listings().get(listingId);
	const v = ideas().view(l.ideaId);
	if (!ways().get("gumroad")) return { passed: false, failed: ["The Gumroad way is missing."] };
	const r = quickGate(ideaFacts("gumroad", ideas().judgeOf(l.ideaId), v.plan?.body ?? null), new Date());
	return { passed: r.passed, failed: r.rules.filter((x) => !x.pass).map((x) => `${x.title}: ${x.note}`) };
}

/** The listing's idea and plan are still approved, and the plan is still the one the listing was written from. */
function stillApproved(listingId: string): string | null {
	const l = listings().get(listingId);
	const v = ideas().view(l.ideaId);
	if (v.status !== "approved") return "The idea is no longer approved.";
	if (!v.plan || v.plan.id !== l.planId || v.plan.status !== "approved") return "The plan changed or is no longer approved since this listing was written. Write a new listing.";
	return null;
}

export function registerListingsIpc(): void {
	handle(listingsChannels.list, () => listings().list());
	handle(listingsChannels.make, ({ ideaId }) => makeListing(ideaId));
	handle(listingsChannels.pickFile, async ({ id }) => {
		if (listings().get(id).status !== "draft") throw new ListingError("The listing is already on Gumroad.");
		const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
		const opts = { title: "Pick the product file buyers download", properties: ["openFile" as const] };
		const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
		if (r.canceled || !r.filePaths[0]) return listings().get(id);
		return setListingFile(id, r.filePaths[0]);
	});
	handle(listingsChannels.push, async ({ id, confirm }) => {
		const g = gumroadGate(id);
		if (!g.passed && !confirm) throw new ListingError(`The Gumroad way fails ${g.failed.length} gate check(s): ${g.failed.slice(0, 3).join(" ")} Ask again to confirm.`);
		return publisher().push(id);
	});
	handle(listingsChannels.askAgain, ({ id }) => listings().askAgain(id));
	handle(listingsChannels.freeMake, ({ id }) => makeFreeItem(id));
	handle(listingsChannels.freeImage, async ({ id }) => ({ dataUrl: await freeImage(id) }));
	handle(listingsChannels.freeShow, ({ id }) => {
		const name = listings().imageNameOf(id);
		if (!name || !/^free-[0-9a-f-]{36}\.png$/.test(name)) throw new ListingError("No free item picture yet.");
		shell.showItemInFolder(join(freeDir(), name));
		return { ok: true as const };
	});
	handle(listingsChannels.gumroadGet, () => gumroadView());
	handle(listingsChannels.gumroadSave, async ({ token: t }) => {
		const v = t.trim();
		if (!v) repos.settings.remove(TOKEN_KEY);
		else {
			if (!/^[\x21-\x7e]{8,4000}$/.test(v)) throw new ListingError("The token is 8 to 4,000 characters, no spaces.");
			repos.settings.set(TOKEN_KEY, b64.to(await keystore.seal(v)));
		}
		tokenLost = false;
		pub = null;
		activity().add({ actor: "owner", kind: "credential", outcome: "ok", summary: v ? "Saved a Gumroad access token." : "Removed the Gumroad access token." });
		return gumroadView();
	});
}
