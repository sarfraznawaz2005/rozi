import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createMenuService, MenuError, menuPage, menuProblems, pdfPageCount } from "../src/main/orders/menus";
import { createOrders } from "../src/main/orders/orders";
import type { PageInput } from "../src/main/render/page";
import { menuChannels, menuText, MenuWork, parseMenuText, type MenuWorkInput } from "../src/shared/ipc/menus";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

const TEXT = `# Karahi | کڑاہی | Half / Full
Chicken karahi | چکن کڑاہی | 950 / 1,800
Mutton karahi | مٹن کڑاہی | Rs 1,600 / 3,100 | Fresh daily
# Drinks | مشروبات
Tea | چائے | 80
Lassi | لسی | ۱۵۰`;

const work = (w: MenuWorkInput) => MenuWork.parse(w);

describe("menu text (TASK-080)", () => {
	it("reads sections, Urdu names, two prices, notes, Rs and Urdu digits", () => {
		const s = parseMenuText(TEXT);
		expect(s.map((x) => [x.title, x.titleUr, x.columns])).toEqual([
			["Karahi", "کڑاہی", ["Half", "Full"]],
			["Drinks", "مشروبات", []],
		]);
		expect(s[0]!.items[0]).toEqual({ name: "Chicken karahi", nameUr: "چکن کڑاہی", prices: [950, 1800], note: "" });
		expect(s[0]!.items[1]).toMatchObject({ prices: [1600, 3100], note: "Fresh daily" });
		expect(s[1]!.items.map((i) => i.prices)).toEqual([[80], [150]]);
	});

	it("an Urdu-only line keeps the second Urdu field as the note, and a dash is no price", () => {
		const [s] = parseMenuText("چائے | 80 | تازہ\nسموسہ | -");
		expect(s!.items[0]).toEqual({ name: "", nameUr: "چائے", prices: [80], note: "تازہ" });
		expect(s!.items[1]!.prices).toEqual([null]);
	});

	it("items before the first section go in a section with no title; a name with digits stays a name", () => {
		const [s] = parseMenuText("7up 500ml | 120\nPizza 8/12 inch | 900 / 1,500");
		expect(s!.title).toBe("");
		expect(s!.items.map((i) => [i.name, i.prices])).toEqual([
			["7up 500ml", [120]],
			["Pizza 8/12 inch", [900, 1500]],
		]);
	});

	it("text -> sections -> text -> sections gives the same sections", () => {
		const s = parseMenuText(TEXT);
		expect(parseMenuText(menuText(s))).toEqual(s);
		expect(menuText(s)).toContain("Mutton karahi | مٹن کڑاہی | 1,600 / 3,100 | Fresh daily");
	});
});

describe("menu page (TASK-080)", () => {
	const both = work({ lang: "both", shopName: "Ali Tikka", shopNameUr: "علی تکہ", phone: "0300 1112223", sections: parseMenuText(TEXT) });

	it("both languages: English page with Urdu names right to left, prices with commas, columns", () => {
		const p = menuPage(both);
		expect(p.lang).toBe("en");
		expect(p.lineHeight).toBeGreaterThanOrEqual(1.8);
		expect(p.body).toContain('<span class="u name" dir="rtl" lang="ur">چکن کڑاہی</span>');
		expect(p.body).toContain("<bdi dir=\"ltr\">1,800</bdi>");
		expect(p.body).toContain("<span>Half</span><span>Full</span>");
		expect(p.body).toContain("Menu · ");
		expect(p.body).toContain("علی تکہ");
	});

	it("Urdu: right-to-left page with Urdu words, and digits and Latin kept left to right", () => {
		const p = menuPage({ ...both, lang: "ur" });
		expect(p.lang).toBe("ur");
		expect(p.body).toContain("مینو");
		expect(p.body).toContain("چکن کڑاہی");
		expect(p.body).not.toContain("Chicken karahi");
		expect(p.body).toContain('<bdi dir="ltr">0300 1112223</bdi>');
		expect(p.title).toBe("مینو - Ali Tikka");
		expect(p.body).toContain("<span>ہاف</span><span>فل</span>");
	});

	it("English: no Urdu item names; a long list goes in two columns", () => {
		const many = Array.from({ length: 20 }, (_, i) => `Item ${i + 1} | ${100 + i}`);
		const p = menuPage(work({ lang: "en", shopName: "Shop", sections: parseMenuText(`# A\n${many.slice(0, 10).join("\n")}\n# B\n${many.slice(10).join("\n")}`) }));
		expect(p.body).toContain('class="body cols2"');
		expect(menuPage({ ...both, lang: "en" }).body).not.toContain("چکن");
	});

	it("text from the owner is escaped, and every look has its own colours", () => {
		const p = menuPage(work({ shopName: '<img src=x onerror="1">', sections: parseMenuText("<b>Tea</b> | 80") }));
		expect(p.body).not.toContain("<img");
		expect(p.body).toContain("&lt;b&gt;Tea&lt;/b&gt;");
		const css = (["classic", "bold", "plain"] as const).map((style) => menuPage({ ...both, style }).css);
		expect(new Set(css).size).toBe(3);
		expect(css[2]).not.toMatch(/#0F766E|#B45309/);
	});
});

describe("menu checks (TASK-080)", () => {
	it("blocks with no items or no shop name", () => {
		expect(menuProblems(work({})).blockers).toEqual(["Add at least one item.", "Add the shop's name."]);
		expect(menuProblems(work({ shopNameUr: "علی", sections: parseMenuText("Tea | 80") })).blockers).toEqual([]);
	});

	it("finds missing prices, zero, price columns that do not match, missing names and repeats", () => {
		const t = `# Karahi | Half / Full
Chicken | 950
Mutton | 0 / 3100
# Rolls
Zinger | 300 / 450
Zinger | 300
Paratha`;
		const c = menuProblems(work({ lang: "both", shopName: "Ali", sections: parseMenuText(t) })).checks.join("\n");
		expect(c).toMatch(/No price yet.*: Paratha\./);
		expect(c).toMatch(/Price is 0.*: Mutton\./);
		expect(c).toMatch(/More prices than column names.*: Zinger\./);
		expect(c).toMatch(/Fewer prices than columns.*: Chicken\./);
		expect(c).toMatch(/No Urdu name: Chicken, Mutton, Zinger, Zinger and 1 more\./);
		expect(c).toMatch(/Written twice in the same section: Zinger\./);
		expect(c).toMatch(/one language only/);
		expect(c).toMatch(/Read every name and price/);
	});

	it("counts PDF pages", () => {
		const fake = Buffer.from("<< /Type /Pages /Kids [3 0 R 4 0 R] >> << /Type /Page >> <</Type/Page>>", "latin1");
		expect(pdfPageCount(fake)).toBe(2);
	});
});

async function setup(request = "Menu for my tikka shop") {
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
		return { bytes: Buffer.from(how === "pdf" ? "%PDF /Type /Page" : "PNG"), width: 794, height: 1123, title: page.title };
	};
	const menus = createMenuService({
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
	const order = orders.create({ customerName: "Ali Tikka", customerContact: null, service: "menu", request, pricePkr: 1000 });
	return { menus, orders, order, root, rendered, opened };
}

describe("menu service (TASK-080)", () => {
	it("starts from the order, and guesses a price list from the request", async () => {
		const m = await setup();
		expect(m.menus.get(m.order.id).work).toMatchObject({ kind: "menu", lang: "both", style: "classic", shopName: "Ali Tikka" });
		const p = await setup("Rate list for my mobile repair shop");
		expect(p.menus.get(p.order.id).work.kind).toBe("prices");
	});

	it("saves, clears the checks, makes the PDF and a sharp PNG, and opens only its own files", async () => {
		const { menus, orders, order, root, rendered, opened } = await setup();
		await expect(menus.make(order.id)).rejects.toThrow(/at least one item/);
		orders.check(order.id, "names", true);
		const v = menus.save(order.id, { ...menus.get(order.id).work, shopNameUr: "علی تکہ", sections: parseMenuText(TEXT) });
		expect(orders.get(order.id).checklist.items.every((i) => !i.tickedAt)).toBe(true);
		expect(v.blockers).toEqual([]);
		const made = await menus.make(order.id);
		expect(made.files.map((f) => [f.name, f.kind, f.pages])).toEqual([
			["Menu - Ali Tikka.pdf", "pdf", 1],
			["Menu - Ali Tikka.png", "png", undefined],
		]);
		expect(rendered.map((r) => [r.how, r.scale])).toEqual([
			["pdf", undefined],
			["png", 2],
		]);
		expect(existsSync(join(root, "customers", order.id, "Menu - Ali Tikka.png"))).toBe(true);
		expect((await menus.make(order.id)).files).toHaveLength(2);
		await menus.open(order.id, "Menu - Ali Tikka.pdf");
		expect(opened).toEqual([join(root, "customers", order.id, "Menu - Ali Tikka.pdf")]);
		await expect(menus.open(order.id, "..\\..\\rozi.db")).rejects.toThrow(MenuError);
		expect((await menus.preview(order.id)).png).toBe(Buffer.from("PNG").toString("base64"));
	});

	it("only works on open menu orders", async () => {
		const { menus, orders, order } = await setup();
		const cv = orders.create({ customerName: "X", customerContact: null, service: "cv", request: "cv", pricePkr: 500 });
		expect(() => menus.get(cv.id)).toThrow(/not a menu/);
		orders.cancel(order.id);
		expect(() => menus.save(order.id, menus.get(order.id).work)).toThrow(/cancelled/);
	});

	it("the channels exist", () => {
		expect(Object.values(menuChannels).map((c) => c.name)).toEqual(["menus:get", "menus:save", "menus:preview", "menus:make", "menus:open"]);
	});
});
