import { createHash } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createGumroad, GumroadUnsure, type Gumroad, type GumroadProduct } from "../src/main/listings/gumroad";
import { createPublisher } from "../src/main/listings/publisher";
import { createListings } from "../src/main/listings/store";
import type { PlanOut } from "../src/shared/ideas/plan";
import { bannedOnGumroad, checkListing, descriptionHtml, priceCents, type ListingOut } from "../src/shared/listings/listing";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

const PLAN: PlanOut = {
	summary: "A printable 30-day budget planner for families in Pakistan, 12 pages.", buyer: "Parents who track home spending", price: { amountUsd: 5, model: "one-time", why: "Low first price." },
	offer: "A 12-page PDF planner with a monthly sheet and a bill list.", steps: [{ title: "Make the pages", done: "12 pages" }, { title: "Check print", done: "A4 prints" }], sizeHours: 4,
	needs: { buildTool: false, database: false, mobile: false }, risks: [], killDays: 7, killConversations: 10,
};
const IDEA = "Family budget planner\nA printable budget planner for home spending.";
const GOOD: ListingOut = {
	name: "Family budget planner (printable PDF)",
	summary: "A 12-page printable planner to track home spending each month.",
	description: "Bills come at different times and the month ends before the money does.\n\nThis printable planner puts every bill and every rupee on one page a month, so you see where the money goes.\n\nIt is for parents who run the home budget. Print it on A4 and fill it in with a pen.",
	whatYouGet: ["12 printable A4 pages", "A monthly spending sheet", "A bill list"],
	tags: ["budget planner", "printable"],
};

describe("listing check (TASK-141)", () => {
	it("a listing from the plan passes; the price comes from the plan", () => {
		expect(checkListing(GOOD, PLAN, IDEA)).toEqual({ ok: true, problems: [] });
		expect(priceCents(PLAN)).toBe(500);
		expect(descriptionHtml({ ...GOOD, description: `${GOOD.description}\n\n<script>x</script>` })).not.toContain("<script>");
	});
	it("invented counts, prices, social proof, promises, banned products and 'no AI' fail", () => {
		const bad = (o: Partial<ListingOut>) => checkListing({ ...GOOD, ...o }, PLAN, IDEA).problems.join(" | ");
		expect(bad({ whatYouGet: ["50 printable pages", "A bill list"] })).toMatch(/number 50 /);
		expect(bad({ summary: "Only $3 today: a printable planner for home spending." })).toMatch(/differs from the plan price/);
		expect(bad({ summary: "The bestseller planner loved by parents everywhere." })).toMatch(/bestseller|loved by/i);
		expect(bad({ summary: "A planner that will make money for your family fast." })).toMatch(/promises/);
		expect(bad({ name: "Budget chatbot for families" })).toMatch(/Gumroad bans/);
		expect(bad({ summary: "A printable planner, made with no AI, for home spending." })).toMatch(/without AI/);
		expect(bannedOnGumroad("A PLR pack of 100 ebooks with resell rights")).toMatch(/Gumroad bans/);
		expect(bannedOnGumroad(IDEA)).toBeNull();
	});
	it("plan hours and kill rules do not back a count: only what the Creator sees does", () => {
		// killConversations is 10 and killDays 7, but the Creator never sees them.
		expect(checkListing({ ...GOOD, whatYouGet: ["10 printable pages", "A bill list"] }, PLAN, IDEA).problems.join(" ")).toMatch(/number 10 /);
		expect(checkListing({ ...GOOD, summary: "Planner pages for the 7 days of each week at home." }, PLAN, IDEA).problems.join(" ")).toMatch(/number 7 /);
	});
});

async function setup() {
	const d = openFile(join(tempDir(), "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const t = "2026-12-03T06:00:00.000Z";
	d.prepare("INSERT INTO ideas (id, title, summary, origin, agent_can, owner_does, judge, result, score, passed, judged_by, created_at, updated_at) VALUES ('i1', 'Planner', 'x', 'owner', 'x', 'x', '{}', '{}', 50, 1, 'test', ?, ?)").run(t, t);
	d.prepare("UPDATE ideas SET status = 'approved', decided_at = ? WHERE id = 'i1'").run(t);
	d.prepare("INSERT INTO plans (id, idea_id, body, path, proposed_path, planned_by, created_at, updated_at) VALUES ('p1', 'i1', ?, 'builder', 'builder', 'test', ?, ?)").run(JSON.stringify(PLAN), t, t);
	const L = createListings({ getDb: () => d });
	return { d, L, t };
}

describe("listings table rules (migration 22)", () => {
	it("needs an approved plan; text locks on the store; live needs the owner's yes", async () => {
		const { d, L, t } = await setup();
		const add = () => L.add({ ideaId: "i1", planId: "p1", planVersion: 1, body: GOOD, priceCents: 500, by: "test" });
		expect(add).toThrow(/approved/);
		d.prepare("UPDATE plans SET status = 'approved', decided_at = ? WHERE id = 'p1'").run(t);
		const l = add();
		expect(l).toMatchObject({ status: "draft", priceCents: 500, file: null });
		expect(() => L.approve(l.id)).toThrow(/Only a store draft/);
		expect(() => d.prepare("UPDATE listings SET status = 'live' WHERE id = ?").run(l.id)).toThrow(/approval/);
		L.markPushed(l.id, { storeId: "g1", storeUrl: null, snapshot: { name: GOOD.name, priceCents: 500, fileCount: 1 } });
		expect(() => d.prepare("UPDATE listings SET price_cents = 1 WHERE id = ?").run(l.id)).toThrow(/already on the store/);
		expect(() => d.prepare("UPDATE listings SET status = 'live' WHERE id = ?").run(l.id)).toThrow(/approval/);
		expect(L.waitingForLive().map((x) => x.id)).toEqual([l.id]);
		L.decline(l.id);
		expect(L.waitingForLive()).toEqual([]);
		L.askAgain(l.id);
		L.approve(l.id);
		expect(L.markLive(l.id).status).toBe("live");
	});
});

describe("Gumroad client (TASK-142)", () => {
	type Call = { url: string; method: string; auth: string | null; body: string };
	const fakeFetch = (calls: Call[], o: { uploadBase?: string; hang?: string } = {}) =>
		(async (url: string | URL, init?: RequestInit) => {
			const u = String(url);
			const h = new Headers(init?.headers);
			calls.push({ url: u, method: init?.method ?? "GET", auth: h.get("authorization"), body: typeof init?.body === "string" ? init.body : "" });
			if (o.hang && u.endsWith(o.hang)) throw new Error("The operation was aborted due to timeout");
			const json = (j: unknown) => new Response(JSON.stringify(j), { status: 200, headers: { "content-type": "application/json" } });
			if (u.endsWith("/files/presign")) return json({ success: true, upload_id: "up1", key: "k1", file_url: "https://files.example/k1", parts: [{ part_number: 1, presigned_url: `${o.uploadBase ?? "https://s3.example"}/part1?sig=x` }] });
			if (u.includes("/part1")) return new Response(null, { status: 200, headers: { etag: '"etag1"' } });
			if (u.endsWith("/files/complete")) return json({ success: true, file_url: "https://files.example/k1" });
			if (u.endsWith("/files/abort")) return json({ success: true });
			if (u.endsWith("/products")) return json({ success: true, product: { id: "g1", name: "N", price: 500, published: false } });
			return json({ success: true, product: { id: "g1", name: "N", price: 500, published: false } });
		}) as typeof fetch;

	it("always sends draft=true and published=false; the token goes only to the API host; price in cents", async () => {
		const calls: Call[] = [];
		const g = createGumroad({ token: async () => "tok-secret-123", fetchFn: fakeFetch(calls) });
		const url = await g.uploadFile(new Uint8Array([1, 2, 3]), "planner.pdf");
		await g.createDraft({ name: "N", summary: "S", descriptionHtml: "<p>d</p>", priceCents: 500, tags: ["a"], fileUrl: url, fileName: "planner.pdf" });
		const create = calls.find((c) => c.url.endsWith("/v2/products"))!;
		const form = new URLSearchParams(create.body);
		expect(form.get("draft")).toBe("true");
		expect(form.get("published")).toBe("false");
		expect(form.get("price")).toBe("500");
		expect(form.getAll("files[][url]")).toEqual(["https://files.example/k1"]);
		expect(create.url.startsWith("https://api.gumroad.com/v2/")).toBe(true);
		const upload = calls.find((c) => c.url.includes("/part1"))!;
		expect(upload.auth).toBeNull();
		expect(calls.filter((c) => c.url.startsWith("https://api.gumroad.com")).every((c) => c.auth === "Bearer tok-secret-123")).toBe(true);
		expect(calls.some((c) => c.url.endsWith("/enable"))).toBe(false);
	});

	it("refuses a non-https upload address and aborts; a create timeout is reported, never retried", async () => {
		const calls: Call[] = [];
		const g = createGumroad({ token: async () => "tok-secret-123", fetchFn: fakeFetch(calls, { uploadBase: "http://evil.example" }) });
		await expect(g.uploadFile(new Uint8Array([1]), "a.pdf")).rejects.toThrow(/not https/);
		expect(calls.some((c) => c.url.includes("evil.example"))).toBe(false);
		expect(calls.some((c) => c.url.endsWith("/files/abort"))).toBe(true);
		const calls2: Call[] = [];
		const g2 = createGumroad({ token: async () => "tok-secret-123", fetchFn: fakeFetch(calls2, { hang: "/v2/products" }) });
		await expect(g2.createDraft({ name: "N", summary: "S", descriptionHtml: "d", priceCents: 500, tags: [], fileUrl: "u", fileName: "f" })).rejects.toBeInstanceOf(GumroadUnsure);
		expect(calls2.filter((c) => c.url.endsWith("/v2/products"))).toHaveLength(1);
		await expect(createGumroad({ token: async () => "", fetchFn: fakeFetch([]) }).getProduct("g1")).rejects.toThrow(/No Gumroad access token/);
	});
});

describe("Publisher (TASK-143)", () => {
	const FILE = new Uint8Array([7, 7, 7]);
	const sha = createHash("sha256").update(FILE).digest("hex");
	function fakeGumroad(o: { liveAfterCreate?: boolean; changedName?: string; dropPrice?: boolean; dropFile?: boolean; getFails?: boolean } = {}) {
		const log: string[] = [];
		let p: GumroadProduct = { id: "g1", name: GOOD.name, priceCents: 500, published: false, url: "https://gum.co/x", fileCount: 1 };
		const g = {
			uploadFile: async () => (log.push("upload"), "https://files.example/k1"),
			createDraft: async () => (log.push("create"), (p = { ...p, published: o.liveAfterCreate ? true : false, ...(o.dropPrice ? { priceCents: 0 } : {}), ...(o.dropFile ? { fileCount: 0 } : {}) }), p),
			getProduct: async () => {
				log.push("get");
				if (o.getFails) throw new Error("connection reset");
				return o.changedName && log.includes("create") && log.filter((x) => x === "get").length > 1 ? { ...p, name: o.changedName } : p;
			},
			disable: async () => (log.push("disable"), (p = { ...p, published: false }), p),
			enable: async () => (log.push("enable"), (p = { ...p, published: true }), p),
		} as unknown as Gumroad;
		return { g, log };
	}
	async function ready() {
		const { d, L, t } = await setup();
		d.prepare("UPDATE plans SET status = 'approved', decided_at = ? WHERE id = 'p1'").run(t);
		const l = L.add({ ideaId: "i1", planId: "p1", planVersion: 1, body: GOOD, priceCents: 500, by: "test" });
		L.setFile(l.id, { name: "planner.pdf", path: "C:/x/planner.pdf", size: 3, sha256: sha });
		return { L, l };
	}
	const logs: string[] = [];
	const mk = (L: ReturnType<typeof createListings>, g: Gumroad, file = FILE) => createPublisher({ listings: L, gumroad: () => g, readFile: async () => file, log: (_o, _r, s) => void logs.push(s) });

	it("push makes an unpublished draft and never publishes; going live waits for the yes", async () => {
		const { L, l } = await ready();
		const { g, log } = fakeGumroad();
		const out = await mk(L, g).push(l.id);
		expect(out).toMatchObject({ status: "pushed", storeId: "g1", approvedAt: null });
		expect(log).toEqual(["upload", "create", "get"]);
		const live = await mk(L, g).goLive(l.id);
		expect(live.status).toBe("live");
		expect(log.slice(3)).toEqual(["get", "enable", "get"]);
	});

	it("a product Gumroad shows live after create is turned off at once", async () => {
		const { L, l } = await ready();
		const { g, log } = fakeGumroad({ liveAfterCreate: true });
		expect((await mk(L, g).push(l.id)).status).toBe("pushed");
		expect(log).toContain("disable");
		expect(log).not.toContain("enable");
	});

	it("a draft whose price or file Gumroad dropped never reaches the owner's yes; no second product", async () => {
		for (const o of [{ dropPrice: true }, { dropFile: true }]) {
			const { L, l } = await ready();
			const { g, log } = fakeGumroad(o);
			await expect(mk(L, g).push(l.id)).rejects.toThrow(/differs from the listing/);
			expect(L.get(l.id)).toMatchObject({ status: "draft", storeId: "g1" });
			expect(L.waitingForLive()).toEqual([]);
			await expect(mk(L, g).push(l.id)).rejects.toThrow(/earlier try/);
			expect(log.filter((x) => x === "create")).toHaveLength(1);
			expect(log).not.toContain("enable");
		}
	});

	it("a failed read-back after create keeps the product id, tries to disable, and refuses a second create", async () => {
		const { L, l } = await ready();
		const { g, log } = fakeGumroad({ getFails: true });
		await expect(mk(L, g).push(l.id)).rejects.toThrow(/product exists on Gumroad \(id g1\)/);
		expect(log).toContain("disable");
		expect(L.get(l.id).storeId).toBe("g1");
		await expect(mk(L, g).push(l.id)).rejects.toThrow(/earlier try/);
		expect(log.filter((x) => x === "create")).toHaveLength(1);
	});

	it("a change on Gumroad after the owner looked voids the yes; a changed file is refused", async () => {
		const { L, l } = await ready();
		const { g, log } = fakeGumroad({ changedName: "Something else" });
		await mk(L, g).push(l.id);
		await expect(mk(L, g).goLive(l.id)).rejects.toThrow(/differs from what you approved/);
		expect(log).not.toContain("enable");
		expect(L.get(l.id)).toMatchObject({ status: "pushed", approvedAt: null });
		const r2 = await ready();
		await expect(mk(r2.L, fakeGumroad().g, new Uint8Array([9])).push(r2.l.id)).rejects.toThrow(/file changed/);
	});
});

import { checkFreeItem, shareLink, type FreeItemOut } from "../src/shared/listings/listing";
import { shareSource } from "../src/main/approvals/sources";

describe("free item (TASK-148)", () => {
	const FREE: FreeItemOut = {
		title: "Track home spending on one page",
		tips: ["Write every bill on the first day of the month.", "Keep one line for surprise costs.", "Check the page each Friday with your family."],
		statusText: "A simple way to see where the home money goes. Free to use.",
		contactMessage: "Salam, you asked how we track the home budget. Here is a page that helps us, free to use.",
		groupPost: "Some of you asked about home budgets. Here are a few tips that work for us. Free to use.",
	};
	it("a helpful item passes; links, phones, selling words, chain words and invented counts fail", () => {
		expect(checkFreeItem(FREE, PLAN, IDEA)).toEqual({ ok: true, problems: [] });
		const bad = (o: Partial<FreeItemOut>) => checkFreeItem({ ...FREE, ...o }, PLAN, IDEA).problems.join(" | ");
		expect(bad({ statusText: "Get it at gumroad.com/l/planner today, free to use." })).toMatch(/No links/);
		expect(bad({ contactMessage: "Salam, call me on 0300 1234567 for the full planner, it helps a lot." })).toMatch(/phone/);
		expect(bad({ groupPost: "Buy the full planner now, it helps a lot with the home budget money." })).toMatch(/selling words/);
		expect(bad({ groupPost: "Please forward this to all your groups so every family can use it." })).toMatch(/chain/);
		expect(bad({ tips: ["Use 25 lines for bills each month.", "Keep one line for surprise costs.", "Check it each Friday."] })).toMatch(/number 25 /);
	});
	it("the link is printed only for a live listing on an https Gumroad page", () => {
		expect(shareLink("live", "https://ahmed.gumroad.com/l/planner")).toBe("https://ahmed.gumroad.com/l/planner");
		expect(shareLink("pushed", "https://ahmed.gumroad.com/l/planner")).toBeNull();
		expect(shareLink("live", "https://evil.example/l/planner")).toBeNull();
		expect(shareLink("live", "http://gumroad.com/l/x")).toBeNull();
	});
	it("one share card per listing; the owner answers it; cancel closes it for good", async () => {
		const { d, L, t } = await setup();
		d.prepare("UPDATE plans SET status = 'approved', decided_at = ? WHERE id = 'p1'").run(t);
		const l = L.add({ ideaId: "i1", planId: "p1", planVersion: 1, body: GOOD, priceCents: 500, by: "test" });
		const add = (id: string) => L.addFreeItem({ id, listingId: l.id, body: FREE, productLine: "From x ($5.00).", link: null, imageName: `free-${id}.png`, by: "test" });
		add("00000000-0000-0000-0000-000000000001");
		add("00000000-0000-0000-0000-000000000002");
		expect(L.freeWaiting().map((f) => f.id)).toEqual(["00000000-0000-0000-0000-000000000002"]);
		const done: string[] = [];
		const src = shareSource({ list: () => L.freeWaiting().map((f) => ({ id: f.id, listingId: f.listingId, listingName: f.listingName, title: f.body.title, statusText: f.body.statusText, productLine: f.productLine, createdAt: f.createdAt })), answer: (id, s, n) => L.answerFree(id, s, n), finished: (ref, o) => void done.push(`${ref}:${o}`) });
		const [item] = src.list();
		expect(item).toMatchObject({ kind: "needs_you", source: "share", outside: false });
		expect(item!.card!.steps.join(" ")).toMatch(/once/);
		await src.answer({ ...item!, error: null }, "cancel", null);
		expect(src.list()).toEqual([]);
		expect(done).toEqual([]);
		expect(L.get(l.id).freeItem).toMatchObject({ status: "cancelled" });
		add("00000000-0000-0000-0000-000000000003");
		const [i3] = src.list();
		await src.answer({ ...i3!, error: null }, "done", "Posted on Status");
		expect(L.get(l.id).freeItem).toMatchObject({ status: "shared", note: "Posted on Status" });
		expect(done).toEqual(["00000000-0000-0000-0000-000000000003:done"]);
	});
});
