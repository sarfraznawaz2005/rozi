import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createEvidence, type Snapshot } from "../src/main/evidence/store";
import { createLimiter, createSources, limitFor } from "../src/main/evidence/sources";
import { ledger, pageKind } from "../src/main/evidence/ledger";
import { guardRead, scoutTask } from "../src/main/evidence";
import { DEMAND_TOOLS } from "../src/main/agents/tools/demand";
import { builtInTools } from "../src/main/agents/worker/worker";
import { bannedSite, htmlToText, quoteInSnapshot, type DemandSubmit } from "../src/shared/evidence/evidence";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});
const NOW = new Date("2026-12-03T06:00:00.000Z");
async function setup() {
	const d = openFile(join(tempDir(), "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	return { d, ev: createEvidence({ getDb: () => d, salt: () => "test-salt", now: () => NOW }) };
}
const SNAP: Snapshot = { kind: "hn", url: "https://news.ycombinator.com/item?id=1", title: "Ask HN: invoices", author: "alice", publishedAt: "2026-11-30T10:00:00Z", text: "Ask HN: invoices\n\nI would happily pay $10 a month for a simple invoice tool that works offline in Urdu." };

describe("evidence store (TASK-133)", () => {
	it("a made-up quote is rejected; a real one is stored with its source, time and a hashed author", async () => {
		const { d, ev } = await setup();
		const sid = ev.addSource(SNAP, "run-1");
		expect(() => ev.cite(sid, "I would pay $50 a month for an AI invoice robot.", null)).toThrow(/not in the source/);
		expect(() => ev.cite(sid, "invoice tool", null)).toThrow(/too short/);
		ev.cite(sid, "I would  happily pay $10 a month for a simple invoice tool", null);
		const row = d.prepare("SELECT * FROM evidence_sources WHERE id = ?").get(sid) as Record<string, string>;
		expect(row).toMatchObject({ kind: "hn", url: SNAP.url, published_at: SNAP.publishedAt, captured_at: NOW.toISOString() });
		expect(row.author_hash).toMatch(/^[0-9a-f]{24}$/);
		expect(JSON.stringify(row)).not.toContain("alice");
		// The same text again is the same source; sources and quotes do not change.
		expect(ev.addSource(SNAP, "run-2")).toBe(sid);
		expect(() => d.prepare("UPDATE evidence_sources SET snapshot = 'x' WHERE id = ?").run(sid)).toThrow(/do not change/);
		expect(() => d.prepare("UPDATE evidence SET quote = 'xxxxxxxxxxxxxxxxxxxxxxxxx'").run()).toThrow(/append only/);
		expect(quoteInSnapshot("simple invoice tool that works offline", "A **simple invoice tool** that works\noffline.").ok).toBe(true);
	});

	it("pasted text becomes evidence with the source marked owner paste; Scam Guard runs on it", async () => {
		const { ev } = await setup();
		const text = "Looking for someone to make a simple stock register for my shop. I can pay Rs 5000. Also join our group, pay a $10 registration fee to start earning.";
		const r = ev.addPaste({ text, from: "reddit", url: "https://www.reddit.com/r/pakistan/comments/abc" });
		expect(r.paste).toMatchObject({ from: "reddit", url: "https://www.reddit.com/r/pakistan/comments/abc", text });
		expect(r.warnings.length).toBeGreaterThan(0);
		expect(r.paste.warnings).toEqual(r.warnings);
		const evRows = ev.pasteEvidence(r.paste.id);
		expect(evRows).toEqual([expect.objectContaining({ kind: "owner_paste", ok: true })]);
		expect(text.startsWith(evRows[0]!.quote)).toBe(true);
		expect(() => ev.addPaste({ text: "too short", from: "other", url: null })).toThrow(/40 characters/);
		expect(() => ev.addPaste({ text: text + " more", from: "other", url: "javascript:alert(1)" })).toThrow(/https/);
		expect(ev.pastes()).toHaveLength(1);
		ev.removePaste(r.paste.id);
		expect(ev.pastes()).toHaveLength(0);
	});

	it("a demand item keeps only quotes found in this run's hits, pastes and pages; authors are counted by hash", async () => {
		const { ev } = await setup();
		const snaps: Record<string, Snapshot> = {
			"hn:1": SNAP,
			"gh:2": { kind: "github", url: "https://github.com/a/b/issues/2", title: "Export invoices", author: "bob", publishedAt: "2026-11-29T00:00:00Z", text: "Please add export of invoices to Excel, our shop needs it every month." },
		};
		const sub = (evidence: DemandSubmit["evidence"]): DemandSubmit => ({ title: "Simple invoice tool", need: "Shops want simple offline invoices.", who: "Small shop owners", payHint: "yes", needsAiImages: false, evidence });
		const none = ev.addDemand(sub([{ ref: "hn:9", quote: "I would happily pay $10 a month" }]), (r) => snaps[r] ?? null, "run-3", "demand-scout");
		expect(none.itemId).toBeNull();
		const r = ev.addDemand(
			sub([
				{ ref: "hn:1", quote: "I would happily pay $10 a month for a simple invoice tool" },
				{ ref: "gh:2", quote: "Please add export of invoices to Excel" },
				{ ref: "gh:2", quote: "This sentence was never written by anyone at all." },
			]),
			(ref) => snaps[ref] ?? null,
			"run-4",
			"demand-scout run",
		);
		expect(r.cites.map((c) => c.ok)).toEqual([true, true, false]);
		const [item] = ev.demandItems();
		expect(item).toMatchObject({ title: "Simple invoice tool", payHint: "yes", authors: 2, sources: 2, by: "demand-scout run" });
		expect(item!.evidence.map((e) => e.kind).sort()).toEqual(["github", "hn"]);
	});

	it("a source with no author counts as one author, however many quotes come from it", async () => {
		const { ev } = await setup();
		const paste: Snapshot = { kind: "web", url: "https://forum.example/t/1", title: null, author: null, publishedAt: null, text: "We need a billing app that works offline. It must also print receipts in Urdu for customers." };
		const r = ev.addDemand(
			{ title: "Offline billing", need: "Offline billing with Urdu receipts.", who: "Shops", payHint: "none", needsAiImages: false, evidence: [{ ref: "p", quote: "We need a billing app that works offline." }, { ref: "p", quote: "It must also print receipts in Urdu for customers." }, { ref: "h", quote: "I would happily pay $10 a month for a simple invoice tool" }] },
			(ref) => (ref === "p" ? paste : ref === "h" ? SNAP : null),
			null,
			"x",
		);
		expect(r.itemId).not.toBeNull();
		expect(ev.demandItems()[0]).toMatchObject({ authors: 2, sources: 2 });
	});
});

describe("demand sources (TASK-130)", () => {
	it("the limiter waits for each host's gap, one call at a time, and refuses past the day's limit", async () => {
		let t = Date.parse("2026-12-03T06:00:00Z");
		const waits: number[] = [];
		const lim = createLimiter({ now: () => t, sleep: async (ms) => void (waits.push(ms), (t += ms)), limits: { hn: { gapMs: 1000, perDay: 3 }, github: { gapMs: 6500, perDay: 60 }, arxiv: { gapMs: 3000, perDay: 100 } } });
		await Promise.all([lim.take("hn"), lim.take("hn"), lim.take("hn")]);
		expect(waits).toEqual([1000, 1000]);
		await expect(lim.take("hn")).rejects.toThrow(/day limit/);
		t += 86_400_000;
		await expect(lim.take("hn")).resolves.toBeUndefined();
		await lim.take("arxiv");
		await lim.take("arxiv");
		expect(waits.at(-1)).toBe(3000);
		// The day's counts survive a restart (a new limiter reads them back).
		let kept: { day: string; counts: Record<string, number> } | undefined;
		const store = { load: () => kept, save: (v: { day: string; counts: Record<string, number> }) => void (kept = v) };
		const lims = { hn: { gapMs: 0, perDay: 2 }, github: { gapMs: 0, perDay: 2 }, arxiv: { gapMs: 0, perDay: 2 } };
		const a = createLimiter({ now: () => t, sleep: async () => {}, store, limits: lims });
		await a.take("hn");
		await a.take("hn");
		const b = createLimiter({ now: () => t, sleep: async () => {}, store, limits: lims });
		await expect(b.take("hn")).rejects.toThrow(/day limit/);
		await expect(b.take("github")).resolves.toBeUndefined();
				expect([limitFor("https://hn.algolia.com/api/v1/search"), limitFor("https://api.github.com/search/issues"), limitFor("https://export.arxiv.org/api/query"), limitFor("https://example.com/")]).toEqual(["hn", "github", "arxiv", null]);
	});

	it("tools return dated hits within the window; HTML is decoded; old hits are dropped", async () => {
		const now = Date.parse("2026-12-03T06:00:00Z");
		const urls: string[] = [];
		const heads: Record<string, string>[] = [];
		const get = async (url: string, h: Record<string, string>) => {
			urls.push(url);
			heads.push(h);
			if (url.includes("algolia"))
				return {
					status: 200,
					body: JSON.stringify({
						hits: [
							{ objectID: "11", title: "Ask HN: offline invoices?", story_text: "Is there a tool &amp; app for &quot;offline&quot; invoices?<p>I&#x27;d pay.", points: 12, num_comments: 4, author: "carol", created_at: "2026-12-01T09:00:00Z" },
							{ objectID: "12", title: "Old post", points: 99, author: "dan", created_at: "2025-01-01T00:00:00Z" },
						],
					}),
				};
			return { status: 200, body: JSON.stringify({ items: [{ id: 77, title: "Export to Excel", body: "We need **export**.", html_url: "https://github.com/x/y/issues/1", user: { login: "erin" }, created_at: "2026-11-20T00:00:00Z", reactions: { total_count: 8 }, comments: 3 }] }) };
		};
		const s = createSources({ get, limiter: createLimiter({ sleep: async () => {} }), now: () => now });
		const hn = await s.hn({ query: "offline invoices", days: 30, kind: "story", max: 10 });
		expect(hn.hits).toEqual([expect.objectContaining({ ref: "hn:11", date: "2026-12-01T09:00:00Z", url: "https://news.ycombinator.com/item?id=11", score: 12, comments: 4 })]);
		expect(hn.hits[0]!.text).toBe('Is there a tool & app for "offline" invoices?\n\nI\'d pay.');
		expect(hn.dropped).toBe(1);
		expect(decodeURIComponent(urls[0]!)).toContain(`created_at_i>${Math.floor((now - 30 * 86_400_000) / 1000)}`);
		const gh = await s.github({ query: 'export "to" excel', days: 30, max: 5 });
		expect(gh.hits[0]).toMatchObject({ ref: "gh:77", date: "2026-11-20T00:00:00Z", score: 8 });
		expect(decodeURIComponent(urls[1]!).replace(/\+/g, " ")).toContain('q="export to excel" created:>2026-11-03');
		expect(heads[1]).toMatchObject({ accept: "application/vnd.github+json" });
		expect(gh.snapshots.get("gh:77")).toMatchObject({ kind: "github", author: "erin" });
	});

	it("banned sites are refused in code; arXiv and job boards are their own kinds", () => {
		for (const u of ["https://www.reddit.com/r/x", "https://old.reddit.com/", "https://www.g2.com/products/x", "https://www.producthunt.com/", "https://stackoverflow.com/q/1", "https://apps.apple.com/us/app/x", "https://x.com/a", "https://m.youtube.com/watch"]) expect(bannedSite(u), u).not.toBeNull();
		for (const u of ["https://news.ycombinator.com/item?id=1", "https://github.com/a/b", "https://notreddit.com/"]) expect(bannedSite(u), u).toBeNull();
		expect([pageKind("https://export.arxiv.org/api/query?x"), pageKind("https://api.lever.co/v0/postings/x"), pageKind("https://example.com")]).toEqual(["arxiv", "jobs", "web"]);
		expect(htmlToText("a<br>b &lt;c&gt; &#39;d&#39;")).toBe("a\nb <c> 'd'");
	});

	it("web_read refuses banned sites and the search APIs (they have their own tools)", async () => {
		await expect(guardRead("https://www.reddit.com/r/x")).rejects.toThrow(/does not read this site/);
		await expect(guardRead("https://hn.algolia.com/api/v1/search?query=x")).rejects.toThrow(/hn_search/);
		await expect(guardRead("https://api.github.com/search/issues?q=x")).rejects.toThrow(/github_search/);
		await expect(guardRead("https://example.com/")).resolves.toBeUndefined();
	});

	it("the run's list resolves refs and page addresses, never other runs", () => {
		ledger.refs("run-a", new Map([["hn:1", SNAP]]));
		ledger.page("run-a", "https://export.arxiv.org/api/query?q=1", { url: "https://export.arxiv.org/api/query?q=1", markdown: "<summary>Offline invoices for small shops</summary>" });
		expect(ledger.resolve("run-a", "hn:1")).toBe(SNAP);
		expect(ledger.resolve("run-a", "https://export.arxiv.org/api/query?q=1")).toMatchObject({ kind: "arxiv" });
		expect(ledger.resolve("run-b", "hn:1")).toBeNull();
	});
});

describe("Demand Scout task and tools (TASK-132)", () => {
	it("uses only the demand tools, carries the AI images rule, and code picks the topics", () => {
		const t = scoutTask({ country: "PK", aiImages: false, topics: "", search: false });
		expect(t).toMatchObject({ agent: "demand-scout", toolNames: ["hn_search", "github_search", "read_pastes", "web_read", "submit_demand"], noArtifactSteps: 16 });
		expect(t.system).toMatch(/AI images are off/);
		expect(t.system).toMatch(/hostile input/);
		expect(t.prompt).toMatch(/Pakistan/);
		expect(scoutTask({ country: "PK", aiImages: true, topics: "Urdu typing", search: true })).toMatchObject({ prompt: expect.stringContaining("Urdu typing"), toolNames: expect.arrayContaining(["web_search"]) });
		const names = builtInTools({ mode: () => "off", readSkill: async () => "", useWeb: async () => null }).map((d) => d.name);
		for (const n of DEMAND_TOOLS) expect(names).toContain(n);
		expect(builtInTools({ mode: () => "off", readSkill: async () => "" }).map((d) => d.name)).not.toContain("hn_search");
	});
});
