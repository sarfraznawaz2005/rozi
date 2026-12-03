import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createGates } from "../src/main/orders/gates";
import { createOrders, OrderError } from "../src/main/orders/orders";
import { createSalesKit, SalesKitError } from "../src/main/orders/sales-kit";
import { createServiceTrials, ServiceTrialError } from "../src/main/orders/services";
import { createWebsiteService, siteHtml, siteProblems, waNumber, WebsiteError } from "../src/main/orders/website";
import type { PageInput } from "../src/main/render/page";
import { checkGate, GateInput } from "../src/shared/ipc/gates";
import { parseSiteItems, WebsiteWork } from "../src/shared/ipc/website";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

const NOW = new Date(2026, 11, 2, 12);
const PASS: GateInput = {
	humanMinutes: 50,
	freeToPublish: true,
	demandLinks: ["https://www.olx.com.pk/item/a", "https://www.olx.com.pk/item/b", "https://www.facebook.com/groups/x/posts/1"],
	demandSeenOn: "2026-11-30",
};

async function setup() {
	const root = tempDir();
	const d = openFile(join(root, "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	const gates = createGates({ repos, now: () => NOW });
	const offReason = (s: string) => gates.offReason(s);
	const orders = createOrders({ repos, db: () => d, offReason });
	const trials = createServiceTrials({ repos, db: () => d, offReason });
	const kits = createSalesKit({ repos, ai: (() => {
		throw new Error("no AI in this test");
	}) as never, offReason });
	const rendered: PageInput[] = [];
	const shown: string[] = [];
	const site = createWebsiteService({
		repos,
		workChanged: (id) => orders.workChanged(id),
		render: () => ({
			png: async (page: PageInput) => {
				rendered.push(page);
				return { bytes: Buffer.from("PNG"), width: 390, height: 844, title: page.title };
			},
		}),
		dirFor: (id) => {
			const dir = join(root, "customers", id);
			mkdirSync(dir, { recursive: true });
			return dir;
		},
		offReason,
		showInFolder: (p) => void shown.push(p),
		now: () => NOW,
	});
	return { d, repos, gates, orders, trials, kits, site, root, rendered, shown };
}
const newOrder = (service = "website") => ({ customerName: "Bilal Barber", customerContact: null, service, request: "A small site for my barber shop", pricePkr: 4000 });

describe("quick earning gate (TASK-089)", () => {
	it("nine rules; unknown fails; each owner fact is checked", () => {
		const empty = checkGate(GateInput.parse({}), NOW);
		expect(empty.map((r) => r.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
		expect(empty.filter((r) => !r.pass).map((r) => r.n)).toEqual([1, 4, 5]);
		expect(checkGate(PASS, NOW).every((r) => r.pass)).toBe(true);
		const fail = (over: Partial<GateInput>) => checkGate({ ...PASS, ...over }, NOW).filter((r) => !r.pass).map((r) => r.n);
		expect(fail({ humanMinutes: 61 })).toEqual([1]);
		expect(fail({ humanMinutes: 60 })).toEqual([]);
		expect(fail({ freeToPublish: false })).toEqual([4]);
		expect(fail({ demandLinks: PASS.demandLinks.slice(0, 2) })).toEqual([5]);
		expect(fail({ demandLinks: [PASS.demandLinks[0]!, PASS.demandLinks[0]!, "not a link"] })).toEqual([5]);
		expect(fail({ demandSeenOn: "2026-11-24" })).toEqual([5]); // 8 days old
		expect(fail({ demandSeenOn: "2026-12-09" })).toEqual([5]); // in the future
		expect(fail({ demandSeenOn: null })).toEqual([5]);
	});

	it("off by default: main refuses orders, a trial start and the Sales Kit; old orders still open", async () => {
		const t = await setup();
		// An order made before the gate existed (straight into the table).
		const old = t.repos.orders.create({ customerName: "Old", customerContact: null, service: "website", request: "old", pricePkr: 3000 });
		expect(() => t.orders.create(newOrder())).toThrow(OrderError);
		expect(() => t.orders.create(newOrder())).toThrow(/Simple shop website is off\. It has not passed the quick earning gate/);
		const cv = t.orders.create(newOrder("cv"));
		expect(() => t.orders.update({ id: cv.id, service: "website" })).toThrow(/is off/);
		expect(() => t.trials.start("website")).toThrow(ServiceTrialError);
		const st = t.trials.get("website");
		expect(st.state).toBe("off");
		expect(st.reason).toMatch(/gate check on the Services tab/);
		expect(t.trials.get("cv").state).toBe("not_started"); // not gated, so not off
		expect(() => t.kits.setPrices("website", [{ item: "One page site", pricePkr: 4000 }])).toThrow(SalesKitError);
		await expect(t.kits.make("website")).rejects.toThrow(/is off/);
		expect(t.gates.get("website")).toMatchObject({ record: null, passed: false });
		// The old order still opens; its facts can be saved, but no site is made.
		expect(t.orders.get(old.id).service).toBe("website");
		const v = t.site.get(old.id);
		expect(v.off).toMatch(/is off/);
		t.site.save(old.id, WebsiteWork.parse({ shopName: "Old Shop", phone: "0300 1234567" }));
		await expect(t.site.make(old.id)).rejects.toThrow(WebsiteError);
		expect(t.rendered).toHaveLength(0);
	});

	it("a recorded fail keeps it off and says which rules failed; a recorded pass turns it on", async () => {
		const t = await setup();
		const failed = t.gates.check("website", { ...PASS, humanMinutes: 90 });
		expect(failed.passed).toBe(false);
		expect(failed.record).toMatchObject({ passed: false, checkedAt: NOW.toISOString(), input: { humanMinutes: 90 } });
		expect(t.repos.settings.get<{ passed: boolean }>("gate:website")?.passed).toBe(false);
		expect(() => t.orders.create(newOrder())).toThrow(/\(rule 1 failed\)/);
		expect(t.trials.get("website").state).toBe("off");

		const passed = t.gates.check("website", PASS);
		expect(passed.passed).toBe(true);
		expect(t.trials.get("website").state).toBe("not_started");
		const o = t.orders.create(newOrder());
		expect(o.service).toBe("website");
		expect(t.trials.start("website").state).toBe("trying");
		expect(t.kits.setPrices("website", [{ item: "One page site", pricePkr: 4000 }]).prices).toHaveLength(1);

		// A later check that fails turns it off again.
		t.gates.check("website", { ...PASS, freeToPublish: false });
		expect(t.trials.get("website").state).toBe("off");
		expect(() => t.orders.create(newOrder())).toThrow(/rule 4 failed/);
	});
});

describe("shop website (TASK-089)", () => {
	it("reads items, wa.me numbers and blockers", () => {
		expect(parseSiteItems("Haircut | بال کٹوائی | 300\nShave | Rs 1,500\n\n| |\nبچوں کی کٹنگ")).toEqual([
			{ name: "Haircut", nameUr: "بال کٹوائی", price: 300 },
			{ name: "Shave", nameUr: "", price: 1500 },
			{ name: "", nameUr: "بچوں کی کٹنگ", price: null },
		]);
		expect(waNumber("0300-1234567")).toBe("923001234567");
		expect(waNumber("+92 300 1234567")).toBe("923001234567");
		expect(waNumber("042 35761234")).toBeNull();
		const p = (over: Partial<WebsiteWork>) => siteProblems(WebsiteWork.parse({ shopName: "Bilal", phone: "0300 1234567", ...over })).blockers;
		expect(p({})).toEqual([]);
		expect(p({ shopName: "" })).toEqual(["Type the shop's name."]);
		expect(p({ phone: "" })[0]).toMatch(/phone or WhatsApp/);
		expect(p({ whatsapp: "12345" })[0]).toMatch(/not a Pakistani mobile/);
		expect(p({ mapLink: "https://evil.example/maps" })[0]).toMatch(/Google Maps share link/);
		expect(p({ mapLink: "https://maps.app.goo.gl/AbC123" })).toEqual([]);
		expect(p({ about: "See www.example.com" })[0]).toMatch(/Remove the link/);
		expect(p({ about: "We sell fake experience letters" }).length).toBe(1);
	});

	it("the HTML has no scripts and loads nothing; owner text is escaped", () => {
		const w = WebsiteWork.parse({
			shopName: 'Bilal <script>alert(1)</script> "Cuts"',
			shopNameUr: "بلال ہیئر کٹنگ",
			about: "Since 2015.",
			items: [{ name: "Haircut", nameUr: "بال کٹوائی", price: 300 }],
			phone: "0300 1234567",
			whatsapp: "0300 1234567",
			mapLink: "https://maps.app.goo.gl/AbC123",
		});
		const html = siteHtml(w, 2026);
		expect(html).not.toMatch(/<script|<iframe|<form|<img|<link|@import|url\(/i);
		expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; &quot;Cuts&quot;");
		expect(html).toContain("default-src 'none'");
		expect(html).toContain('href="tel:03001234567"');
		expect(html).toContain('href="https://wa.me/923001234567"');
		expect(html).toContain('href="https://maps.app.goo.gl/AbC123"');
		expect(html).toContain('<meta name="viewport"');
		expect(html).toContain('dir="rtl" lang="ur"');
		expect(html).toContain("Rs 300");
		const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
		expect(hrefs.every((h) => /^(tel:|https:\/\/wa\.me\/|https:\/\/maps\.app\.goo\.gl\/)/.test(h!))).toBe(true);
	});

	it("after a pass: saves, makes the HTML and the phone picture, and only shows the HTML in its folder", async () => {
		const t = await setup();
		t.gates.check("website", PASS);
		const o = t.orders.create(newOrder());
		expect(t.site.get(o.id).work.shopName).toBe("Bilal Barber");
		const v0 = t.site.save(o.id, WebsiteWork.parse({ shopName: "Bilal Barber", phone: "", whatsapp: "" }));
		expect(v0.blockers[0]).toMatch(/phone or WhatsApp/);
		await expect(t.site.make(o.id)).rejects.toThrow(/phone or WhatsApp/);
		t.site.save(o.id, WebsiteWork.parse({ shopName: "Bilal Barber", whatsapp: "0300 1234567", items: [{ name: "Haircut", price: 300 }] }));
		const v = await t.site.make(o.id);
		expect(v.off).toBeNull();
		expect(v.files.map((f) => f.name)).toEqual(["Website - Bilal Barber.html", "Website - Bilal Barber (phone).png"]);
		expect(t.rendered[0]!.size).toMatchObject({ kind: "px", width: 390 });
		const dir = join(t.root, "customers", o.id);
		expect(readFileSync(join(dir, "Website - Bilal Barber.html"), "utf8")).toContain("https://wa.me/923001234567");
		expect(existsSync(join(dir, "Website - Bilal Barber (phone).png"))).toBe(true);
		await t.site.open(o.id, "Website - Bilal Barber.html");
		expect(t.shown).toEqual([join(dir, "Website - Bilal Barber.html")]);
		await expect(t.site.open(o.id, "../rozi.db")).rejects.toThrow(/did not make/);
	});
});
