import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createFlyerService, FlyerError, flyerAmounts, flyerPage, flyerProblems } from "../src/main/orders/flyers";
import { createOrders } from "../src/main/orders/orders";
import type { PageInput } from "../src/main/render/page";
import { flyerChannels, FlyerWork, parsePoints, pointsText, type FlyerWorkInput } from "../src/shared/ipc/flyers";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

const work = (w: FlyerWorkInput) => FlyerWork.parse(w);
const POINTS = `Free home delivery | مفت ہوم ڈیلیوری
- ہر صبح تازہ | Fresh every morning
Open 9 am - 11 pm`;
const full = work({
	shopName: "Karachi Sweets",
	shopNameUr: "کراچی سویٹس",
	headline: "Eid sale on all mithai",
	headlineUr: "عید سیل",
	offer: "20% OFF",
	offerUr: "۲۰ فیصد رعایت",
	until: "Till 30 November",
	points: parsePoints(POINTS),
	phone: "0300 1112223",
	address: "Saddar, Karachi",
});

describe("flyer points (TASK-082)", () => {
	it("reads English and Urdu in any order, drops bullets, and keeps 6 at most", () => {
		expect(parsePoints(POINTS)).toEqual([
			{ en: "Free home delivery", ur: "مفت ہوم ڈیلیوری" },
			{ en: "Fresh every morning", ur: "ہر صبح تازہ" },
			{ en: "Open 9 am - 11 pm", ur: "" },
		]);
		expect(parsePoints(Array.from({ length: 9 }, (_, i) => `Point ${i}`).join("\n"))).toHaveLength(6);
		expect(parsePoints(pointsText(parsePoints(POINTS)))).toEqual(parsePoints(POINTS));
	});
});

describe("flyer page (TASK-082)", () => {
	it("both languages: fixed-size page, headline, Urdu right to left, badge, points, contact band", () => {
		const p = flyerPage(full);
		expect(p.size).toEqual({ kind: "px", width: 794, height: 1123 });
		expect(p.lang).toBe("en");
		expect(p.lineHeight).toBeGreaterThanOrEqual(1.8);
		expect(p.body).toContain("Eid sale on all mithai");
		expect(p.body).toContain('<span class="u " dir="rtl" lang="ur">عید سیل</span>');
		expect(p.body).toContain('class="badge"><span class="" dir="ltr">20% OFF</span>');
		expect(p.body).toContain("مفت ہوم ڈیلیوری");
		expect(p.body).toContain('<bdi dir="ltr">0300 1112223</bdi>');
		expect(p.body.match(/<svg/g)!.length).toBeGreaterThanOrEqual(7); // icon, 3 ticks, calendar, phone, pin
	});

	it("Urdu: right-to-left page with the Urdu text, and English only where Urdu is empty", () => {
		const p = flyerPage({ ...full, lang: "ur" });
		expect(p.lang).toBe("ur");
		expect(p.body).toContain("۲۰ فیصد رعایت");
		expect(p.body).not.toContain("Eid sale");
		expect(p.body).toContain("Open 9 am - 11 pm"); // no Urdu for this point
		expect(p.body).toContain("Till 30 November");
	});

	it("sizes, looks and escaping", () => {
		expect(flyerPage({ ...full, size: "a5" }).size).toEqual({ kind: "px", width: 559, height: 794 });
		expect(flyerPage({ ...full, size: "square" }).css).toContain("width:1080px;height:1080px");
		const css = (["sunrise", "ocean", "mono"] as const).map((look) => flyerPage({ ...full, look }).css);
		expect(new Set(css).size).toBe(3);
		expect(css[2]).not.toMatch(/#EA580C|#F97316/);
		const bad = flyerPage(work({ shopName: "<img src=x>", headline: '<script>alert("x")</script>' }));
		expect(bad.body).not.toMatch(/<img|<script/);
		expect(bad.body).toContain("&lt;script&gt;");
	});

	it("a long headline gets smaller type", () => {
		const big = (h: string) => Number(/<h1 style="font-size:([\d.]+)em"/.exec(flyerPage({ ...full, headline: h }).body)![1]);
		expect(big("Eid sale")).toBeGreaterThan(big("Eid sale on every suit, shoe and bag in the shop"));
	});
});

describe("flyer checks (TASK-082)", () => {
	it("blocks with no shop name or no headline", () => {
		expect(flyerProblems(work({})).blockers).toEqual(["Add the shop's name.", "Add a headline."]);
		expect(flyerProblems(work({ shopNameUr: "دکان", headlineUr: "سیل" })).blockers).toEqual([]);
	});

	it("lists every amount, including Urdu digits, so the owner checks them with the shop", () => {
		expect(flyerAmounts(work({ headline: "Suits from Rs 1,999", offerUr: "۲۰ فیصد", points: [{ en: "Delivery 150/-", ur: "" }] }))).toEqual(["Rs 1,999", "Rs 150", "20%"]);
		const c = flyerProblems(full).checks.join("\n");
		expect(c).toMatch(/Amounts on the flyer: 20%\. Check each one with the shop\./);
		expect(c).toMatch(/1 point is in one language only/);
		expect(c).toMatch(/Read every word and price/);
		expect(c).not.toMatch(/No phone/);
	});

	it("finds a missing phone, a long number in the text, a long badge, and too many words", () => {
		const c = flyerProblems(
			work({ shopName: "A", headline: "Call 03001112223 now", offer: "Big sale for all", size: "a5", points: Array.from({ length: 6 }, (_, i) => ({ en: `Point ${i}`, ur: "نکتہ" })) }),
		).checks.join("\n");
		expect(c).toMatch(/No phone number/);
		expect(c).toMatch(/long number is in the text/);
		expect(c).toMatch(/badge is long/);
		expect(c).toMatch(/Many words for this size/);
	});
});

async function setup() {
	const root = tempDir();
	const d = openFile(join(root, "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	const orders = createOrders({ repos, db: () => d });
	const rendered: { how: string; page: PageInput; scale?: number }[] = [];
	const opened: string[] = [];
	const fake = (how: string) => async (page: PageInput, o?: { scale?: number }) => {
		rendered.push({ how, page, scale: o?.scale });
		return { bytes: Buffer.from(how === "pdf" ? "%PDF" : "PNG"), width: 1588, height: 2246, title: page.title };
	};
	const flyers = createFlyerService({
		repos,
		workChanged: (id) => orders.workChanged(id),
		render: () => ({ pdf: fake("pdf"), png: fake("png") }),
		dirFor: (id) => {
			const dir = join(root, "customers", id);
			mkdirSync(dir, { recursive: true });
			return dir;
		},
		openFile: async (p) => void opened.push(p),
		now: () => new Date(2026, 10, 6),
	});
	const order = orders.create({ customerName: "Karachi Sweets", customerContact: null, service: "flyer", request: "Eid sale flyer", pricePkr: 800 });
	return { flyers, orders, order, root, rendered, opened };
}

describe("flyer service (TASK-082)", () => {
	it("starts from the order's name, saves, clears the checks, makes PDF and PNG, opens only its own files", async () => {
		const { flyers, orders, order, root, rendered, opened } = await setup();
		expect(flyers.get(order.id).work).toMatchObject({ shopName: "Karachi Sweets", lang: "both", look: "sunrise", size: "a4" });
		await expect(flyers.make(order.id)).rejects.toThrow(/headline/);
		orders.check(order.id, "flyer-print", true);
		const v = flyers.save(order.id, full);
		expect(orders.get(order.id).checklist.items.every((i) => !i.tickedAt)).toBe(true);
		expect(v.blockers).toEqual([]);
		const made = await flyers.make(order.id);
		expect(made.files.map((f) => [f.name, f.kind])).toEqual([
			["Flyer - Karachi Sweets.pdf", "pdf"],
			["Flyer - Karachi Sweets.png", "png"],
		]);
		expect(rendered.map((r) => [r.how, r.scale])).toEqual([
			["pdf", undefined],
			["png", 2],
		]);
		expect(existsSync(join(root, "customers", order.id, "Flyer - Karachi Sweets.pdf"))).toBe(true);
		flyers.save(order.id, { ...full, size: "square" });
		await flyers.make(order.id);
		expect(rendered.at(-1)!.scale).toBe(1);
		expect(flyers.get(order.id).files).toHaveLength(2);
		await flyers.open(order.id, "Flyer - Karachi Sweets.png");
		expect(opened).toEqual([join(root, "customers", order.id, "Flyer - Karachi Sweets.png")]);
		await expect(flyers.open(order.id, "..\\..\\rozi.db")).rejects.toThrow(FlyerError);
		expect((await flyers.preview(order.id)).png).toBe(Buffer.from("PNG").toString("base64"));
	});

	it("only works on open flyer orders", async () => {
		const { flyers, orders, order } = await setup();
		const cv = orders.create({ customerName: "X", customerContact: null, service: "cv", request: "cv", pricePkr: 500 });
		expect(() => flyers.get(cv.id)).toThrow(/not a flyer/);
		orders.cancel(order.id);
		expect(() => flyers.save(order.id, full)).toThrow(/cancelled/);
	});

	it("the channels exist", () => {
		expect(Object.values(flyerChannels).map((c) => c.name)).toEqual(["flyers:get", "flyers:save", "flyers:preview", "flyers:make", "flyers:open"]);
	});
});
