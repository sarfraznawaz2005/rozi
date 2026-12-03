import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openFile } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { ListingOut } from "../src/shared/listings/listing";
import { checkMarketing, codeFiles, esc, landingPage, listingOf, type MarketingFacts, MarketingOut, outsideLoads } from "../src/shared/sell/marketing";
import { tempDir } from "./helpers";

const facts: MarketingFacts = { name: "Notes", summary: "Notes keeps short notes on your PC.", features: ["Write and search notes", "Export notes to a text file", "Dark and light theme"], version: "1.2.0", refund: "30-days" };
const good = (): MarketingOut => ({
	name: "Notes",
	summary: "Short notes on your PC, easy to find again.",
	intro: "Notes is a small Windows app for people who keep many short notes and want to find them again without a big tool.",
	claims: [
		{ text: "Write notes and search them as you type", feature: 1 },
		{ text: "Export your notes to a plain text file", feature: 2 },
		{ text: "Pick a dark or light theme", feature: 3 },
	],
	tags: ["notes", "windows app"],
	priceIdeas: [{ amountUsd: 9, why: "Small desktop tools like this often sell for a few dollars." }],
	faq: [
		{ q: "Does it need the internet?", a: "No. Your notes stay on your PC." },
		{ q: "How do I install it?", a: "Run the setup file and follow the steps." },
		{ q: "Can I get a refund?", a: "Yes, within 30 days of purchase." },
	],
	posts: { whatsappStatus: "I made a small notes app for Windows.", linkedin: "I made Notes, a small Windows app to write and search short notes. It keeps them on your PC.", group: "If the group allows it: I made a small notes app for Windows. Ask me if you want the link." },
	screenshots: [
		{ what: "The search box with notes found", feature: 1 },
		{ what: "The dark theme", feature: 3 },
	],
	page: { headline: "Your notes, found fast", subhead: "Write short notes and search them on your PC.", cta: "Get Notes" },
});

describe("marketing kit (TASK-180)", () => {
	it("a kit that says only what the features do passes, and becomes a valid store listing", () => {
		expect(checkMarketing(good(), facts)).toEqual({ ok: true, problems: [] });
		expect(ListingOut.safeParse(listingOf(good())).success).toBe(true);
	});

	it("a claim with no matching feature is rejected", () => {
		const bad = (f: (m: MarketingOut) => void) => {
			const m = good();
			f(m);
			return checkMarketing(m, facts).problems.join(" | ");
		};
		expect(bad((m) => (m.claims[0] = { text: "Write notes and search them", feature: 9 }))).toMatch(/names feature 9, but there are only 3/);
		expect(bad((m) => (m.claims[1] = { text: "Syncs to the cloud on every device", feature: 1 }))).toMatch(/does not match feature 1/);
		expect(bad((m) => (m.claims[0] = { text: "Search 10000 notes in 2 seconds", feature: 1 }))).toMatch(/The number 10000 is not in the app's facts/);
		expect(bad((m) => (m.intro = `${m.intro} Loved by teachers everywhere.`))).toMatch(/loved by/i);
		expect(bad((m) => (m.screenshots[0] = { what: "The cloud sync screen", feature: 2 }))).toMatch(/screenshot "The cloud sync screen" does not match feature 2/);
		expect(bad((m) => (m.posts.linkedin = `${m.posts.linkedin} See https://notes.example.com`))).toMatch(/No links/);
		expect(bad((m) => (m.page.subhead = "Only $9 today"))).toMatch(/Leave prices out/);
		// The version and the refund days are facts.
		expect(bad((m) => (m.faq[2]!.a = "Yes, within 30 days. This is version 1.2.0."))).toBe("");
	});

	it("the landing page loads no outside resources, even with hostile app text", () => {
		const m = good();
		m.page.headline = `"><img src=https://x.example/a.png>`;
		m.intro = `</style><script src="https://x.example/s.js"></script> url(https://x.example/f.woff) @import "x.css"; ${m.intro}`;
		const f = { ...facts, name: `Notes<link rel=stylesheet href="https://x.example/c.css">` };
		const html = landingPage(m, f);
		expect(outsideLoads(html)).toEqual([]);
		expect(html).toContain("&lt;img src=https://x.example/a.png&gt;");
		expect(html).toMatch(/Content-Security-Policy" content="default-src 'none'/);
		expect(html.match(/<script|<img|<link|<iframe/gi)).toBeNull();
		// The detector itself finds each kind of load.
		for (const x of ['<img src="a.png">', '<script src="a.js"></script>', '<link href="https://a">', '<div style="background:url(a.png)">', '<style>@import "a.css";</style>', '<a href="https://a">x</a>', '<iframe src="https://a">']) expect(outsideLoads(x), x).not.toEqual([]);
		expect(outsideLoads('<a href="#buy">x</a>')).toEqual([]);
		expect(esc(`<a href='x'>&"`)).toBe("&lt;a href=&#39;x&#39;&gt;&amp;&quot;");
	});

	it("code writes the support facts from the checked features and the owner's refund answer", () => {
		const s = codeFiles(facts).support;
		for (const x of facts.features) expect(s).toContain(x);
		expect(s).toMatch(/within 30 days/);
		expect(s).toMatch(/\[your support email or link\]/);
	});

	it("the database approves a marketing kit only for its exact files, and only code checks it", async () => {
		const d = openFile(join(tempDir(), "rozi.db"));
		try {
			await runMigrations(d, MIGRATIONS);
			d.prepare("INSERT INTO sell_apps (id, request, folder, listing, detection, created_at, updated_at) VALUES ('a', 'r', 'D:/x', '{}', '{}', 't', 't')").run();
			const ins = (id: string, by = "code") => d.prepare("INSERT INTO sell_marketing (id, app_id, dir, body, files, files_hash, written_by, checked_by, created_at) VALUES (?, 'a', 'd', '{}', '[]', 'H', 'm', ?, 't')").run(id, by);
			expect(() => ins("x", "ai")).toThrow(/CHECK/);
			ins("m");
			expect(() => d.prepare("UPDATE sell_marketing SET status = 'approved', approved_hash = 'other' WHERE id = 'm'").run()).toThrow(/exact files/);
			d.prepare("UPDATE sell_marketing SET status = 'approved', approved_hash = 'H' WHERE id = 'm'").run();
			expect(() => d.prepare("UPDATE sell_marketing SET body = '{\"x\":1}' WHERE id = 'm'").run()).toThrow(/does not change/);
			// Store draft (TASK-181, migration 31).
			expect(() => d.prepare("INSERT INTO sell_store_choice (app_id, choice, decided_by, decided_at) VALUES ('a', 'store-own', 'ai', 't')").run()).toThrow(/CHECK/);
			const st = (id: string, extra = "") => d.prepare(`INSERT INTO sell_store (id, app_id, marketing_id, name, price_cents, file_name, file_path, file_size, file_sha256, created_at, updated_at${extra ? ", status" : ""}) VALUES (?, 'a', 'm', 'N', 900, 'f', 'p', 2, 'h', 't', 't'${extra ? `, '${extra}'` : ""})`).run(id);
			expect(() => st("s0", "pushed")).toThrow(/starts before Gumroad/);
			st("s1");
			expect(() => d.prepare("UPDATE sell_store SET status = 'live', store_id = 'g', approved_at = 't' WHERE id = 's1'").run()).toThrow(/Only a pushed/);
			d.prepare("UPDATE sell_store SET status = 'pushed', store_id = 'g' WHERE id = 's1'").run();
			expect(() => d.prepare("UPDATE sell_store SET status = 'live' WHERE id = 's1'").run()).toThrow(/owner's yes/);
			expect(() => d.prepare("UPDATE sell_store SET price_cents = 100 WHERE id = 's1'").run()).toThrow(/does not change/);
			d.prepare("UPDATE sell_store SET approved_at = 't' WHERE id = 's1'").run();
			d.prepare("UPDATE sell_store SET status = 'live' WHERE id = 's1'").run();
		} finally {
			d.close();
		}
	});
});
