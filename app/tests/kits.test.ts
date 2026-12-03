import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createKitService, KitError, kitProblems, lakhCrore, parseItems } from "../src/main/orders/kits";
import { createOrders } from "../src/main/orders/orders";
import type { PageInput } from "../src/main/render/page";
import { kitChannels, KitWork } from "../src/shared/ipc/kits";
import { fakeAi } from "./fake-ai";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

type P = Record<string, string>;
const reply = (p: P) => ({ pieces: Object.entries(p).map(([key, text]) => ({ key, text })) });

/* ---------- Google (TASK-084) ---------- */

const G_FACTS = {
	name: "Ali Mobile Repair",
	kind: "Mobile phone repair shop",
	sells: "Screen and battery change, charging port repair and software updates for Android phones and iPhones.",
	services: "Screen change\nBattery change",
	area: "Gulberg, Lahore",
	extra: "Open since 2015. We speak Urdu and English.",
	address: "Shop 12, Main Market, Gulberg II, Lahore",
	hours: "Mon-Sat: 11am-9pm\nSun: closed",
	phone: "0300 1234567",
	website: "",
};
const G_GOOD: P = {
	description:
		"Ali Mobile Repair is a mobile phone repair shop in Gulberg, Lahore. We change screens and batteries, repair charging ports and update software for Android phones and iPhones. We have served customers since 2015, and we speak Urdu and English.",
	categories: "Primary: Mobile phone repair shop\nAdditional: Electronics repair shop",
	"svc-1": "We change cracked or broken screens on Android phones and iPhones.",
	"svc-2": "We change old batteries that do not hold a charge.",
	"review-en": "Thank you for visiting Ali Mobile Repair. If you have a minute, please share your honest experience on Google: [REVIEW LINK]",
	"review-ur": "علی موبائل ریپیئر آنے کا شکریہ۔ براہ کرم گوگل پر اپنی سچی رائے لکھیں: [REVIEW LINK]",
};
/** Planted: a link, a price offer and "best" in the description; a discount in the review request. */
const G_PLANTED: P = {
	...G_GOOD,
	description: `${G_GOOD.description} We are the best repair shop in town. Visit www.alimobile.pk for Rs 500 off.`,
	"review-en": "Leave us a 5 star review and get 10% off your next repair: [REVIEW LINK]",
};

/* ---------- WhatsApp (TASK-085) ---------- */

const W_FACTS = {
	name: "Ali Mobile Repair",
	sells: "Mobile phone repair and phone covers",
	area: "Gulberg, Lahore",
	hours: "Mon-Sat: 11am-9pm\nSun: closed",
	items: "Screen change (Samsung A series) | 4500 | 1 hour\nPhone cover | 500",
	payment: "Cash, JazzCash, Easypaisa",
	delivery: "No delivery. Pickup from the shop only.",
	extra: "Warranty 1 month on screens.",
	address: "Shop 12, Main Market, Gulberg II, Lahore",
	phone: "0300 1234567",
};
const W_GOOD: P = {
	about: "Phone repair and covers in Gulberg, Lahore.",
	description: "Ali Mobile Repair fixes phones and sells covers in Gulberg, Lahore. Send us a message here to ask or to order.",
	greeting: "Hello! Welcome to Ali Mobile Repair. Tell us your phone model and the problem, and we will help.",
	"greeting-ur": "السلام علیکم! علی موبائل ریپیئر میں خوش آمدید۔ اپنے فون کا ماڈل اور مسئلہ بتائیں۔",
	away: "Thank you for your message. The shop is closed now. We open Mon-Sat at 11am and will reply then.",
	"away-ur": "آپ کے پیغام کا شکریہ۔ دکان ابھی بند ہے۔ ہم صبح 11 بجے کھلنے پر جواب دیں گے۔",
	"qr-hours": "We are open Mon-Sat, 11am to 9pm. Sunday closed.",
	"qr-location": "Our shop: [ADDRESS]",
	"qr-prices": "Screen change (Samsung A series): Rs 4,500. Phone cover: Rs 500. See our catalogue for more.",
	"qr-order": "Send your phone model and the problem. We tell you the price and the time.",
	"qr-payment": "You can pay by cash, JazzCash or Easypaisa.",
	"qr-thanks": "Thank you for your order!",
	"item-1": "Screen change for Samsung A series phones. Takes about 1 hour.",
	"item-2": "A cover to keep your phone safe.",
	"faq-1": "Q: Do you give a warranty?\nA: Yes, 1 month on screens.",
	"faq-2": "Q: Do you deliver?\nA: No delivery. You pick up from the shop.",
	"faq-3": "Q: When are you open?\nA: Mon-Sat, 11am to 9pm.",
	"faq-4": "Q: How do I pay?\nA: Cash, JazzCash or Easypaisa.",
	"faq-5": "Q: How long does a screen change take?\nA: About 1 hour.",
};
/** Planted: a price that is not in the catalogue, and a price in a catalogue line. */
const W_PLANTED: P = { ...W_GOOD, "qr-prices": "Screen change: Rs 4,000. Phone cover: Rs 500.", "item-2": "A cover to keep your phone safe. Only Rs 500." };

/* ---------- Property (TASK-087) ---------- */

const P_FACTS = {
	purpose: "For sale",
	type: "House",
	area: "Block C, Wapda Town, Lahore",
	size: "5 marla",
	price: "18500000",
	beds: "3",
	baths: "3",
	features: "Double storey\nGas, electricity and water connected\nNear park",
	papers: "Registry, transfer ready",
	contact: "Imran",
	phone: "0300 1234567",
};
const P_GOOD: P = {
	title: "5 Marla House for Sale in Block C, Wapda Town, Lahore",
	body: "5 marla double storey house for sale in Block C, Wapda Town, Lahore.\n\n- 3 bedrooms\n- 3 bathrooms\n- Gas, electricity and water connected\n- Near park\n\nPapers: registry, transfer ready.",
	"title-ur": "واپڈا ٹاؤن لاہور میں 5 مرلہ گھر برائے فروخت",
	"body-ur": "بلاک C، واپڈا ٹاؤن، لاہور میں 5 مرلہ ڈبل اسٹوری گھر برائے فروخت۔ 3 بیڈروم، 3 باتھ روم۔ گیس، بجلی اور پانی کے کنکشن موجود ہیں۔ پارک کے قریب۔ رجسٹری، ٹرانسفر کے لیے تیار۔",
	status: "5 marla house for sale in Wapda Town, Lahore. 3 bedrooms, near park. Message for details.",
};
/** Planted: an invented bedroom count, a corner plot, a number word and the price. */
const P_PLANTED: P = { ...P_GOOD, body: `${P_GOOD.body!.replace("3 bedrooms", "4 bedrooms")}\n\nCorner house with three bathrooms. Demand Rs 1.85 crore.` };

async function setup(service: "google-profile" | "whatsapp-setup" | "property", queue: unknown[], request = "Set it up please") {
	const root = tempDir();
	const d = openFile(join(root, "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	const orders = createOrders({ repos, db: () => d });
	const fake = fakeAi({ [`kit.${service}`]: queue });
	const pages: PageInput[] = [];
	const kits = createKitService({
		repos,
		workChanged: (id) => orders.workChanged(id),
		ai: fake.ai as never,
		render: () => ({
			pdf: async (p) => {
				pages.push(p);
				return { bytes: Buffer.from(`%PDF ${p.title}`), width: 794, height: 1123, title: p.title };
			},
		}),
		dirFor: (id) => {
			const dir = join(root, "customers", id);
			mkdirSync(dir, { recursive: true });
			return dir;
		},
		now: () => new Date(2026, 11, 2),
	});
	const order = orders.create({ customerName: "Ali Mobile Repair", customerContact: null, service, request, pricePkr: 2000 });
	return { kits, orders, order, fake, root, pages };
}

describe("Google Business Profile kit (TASK-084)", () => {
	it("a link, a price, 'best' and a discount go back for repair; phone and address never go to the AI", async () => {
		const { kits, order, fake } = await setup("google-profile", [reply(G_PLANTED), reply(G_GOOD)]);
		kits.save(order.id, KitWork.parse({ facts: G_FACTS }));
		const v = await kits.write(order.id);
		const seen = fake.seen[0]!;
		expect(seen.customer).toBe(true);
		expect(seen.prompt).not.toMatch(/1234567|Shop 12|11am/);
		const repair = seen.problems[0]!.join("\n");
		expect(repair).toMatch(/"description": The description has a price or an offer/);
		expect(repair).toMatch(/"description": The description has a link/);
		expect(repair).toMatch(/"description": It says "best \/ No. 1"/);
		expect(repair).toMatch(/"review-en": The review request offers something/);
		expect(v.blockers).toEqual([]);
		expect(v.checks).toEqual(["Read every piece with the shop before they paste it."]);
		expect(v.fixed.map((x) => x.label)).toEqual(["Business name", "Address", "Opening hours", "Phone", "Services"]);
		expect(v.steps.join(" ")).toMatch(/primary owner/);
		expect(v.model).toBe("fake-model");
	});

	it("the owner's own text is held to Google's rules; a name in two scripts blocks", async () => {
		const { kits, order } = await setup("google-profile", [reply(G_GOOD)]);
		kits.save(order.id, KitWork.parse({ facts: G_FACTS }));
		const w = (await kits.write(order.id)).work;
		const bad = kits.save(order.id, { ...w, pieces: w.pieces.map((p) => (p.key === "description" ? { ...p, text: `${p.text} Call 0300 1234567 or see alimobile.pk` } : p.key === "review-ur" ? { ...p, text: "اچھا ریویو دیں اور رعایت پائیں [REVIEW LINK]" } : p)) });
		expect(bad.blockers.join(" ")).toMatch(/Description \(From the business\): The description has a link/);
		expect(bad.blockers.join(" ")).toMatch(/phone number/);
		expect(bad.blockers.join(" ")).toMatch(/Review request \(Urdu\): The Urdu review request offers something/);
		// Asking only satisfied customers is review gating (Google bans it); a quality claim the shop did not make is a check.
		const gated = kits.save(order.id, { ...w, pieces: w.pieces.map((p) => (p.key === "review-en" ? { ...p, text: "If you're satisfied, please review us: [REVIEW LINK]" } : p.key === "svc-1" ? { ...p, text: `${p.text} We use quality parts.` } : p)) });
		expect(gated.blockers.join(" ")).toMatch(/Review request \(English\): The review request offers something or asks for good reviews only/);
		expect(gated.checks.join(" ")).toMatch(/Service: Screen change: It says "quality"/);
		await expect(kits.make(order.id)).rejects.toThrow(/Fix these first/);
		const ph = kits.save(order.id, { ...w, pieces: w.pieces.map((p) => (p.key === "description" ? { ...p, text: `${p.text} Call [PHONE].` } : p)) });
		expect(ph.blockers.join(" ")).toMatch(/Description \(From the business\): The description has a phone number, a website or the address/);
		const two = kits.save(order.id, { ...w, facts: { ...G_FACTS, name: "Ali Mobile Repair علی موبائل" } });
		expect(two.blockers.join(" ")).toMatch(/one script only/);
	});

	it("makes a text file and a PDF with the steps, the facts and every piece", async () => {
		const { kits, order, root, pages } = await setup("google-profile", [reply(G_GOOD)]);
		kits.save(order.id, KitWork.parse({ facts: G_FACTS }));
		await kits.write(order.id);
		const v = await kits.make(order.id);
		expect(v.files.map((f) => f.name)).toEqual(["Google Business Profile kit - Ali Mobile Repair.txt", "Google Business Profile kit - Ali Mobile Repair.pdf"]);
		const txt = readFileSync(join(root, "customers", order.id, v.files[0]!.name), "utf8");
		expect(txt.startsWith("﻿Google Business Profile kit - Ali Mobile Repair\r\n")).toBe(true);
		expect(txt).toContain("Shop 12, Main Market, Gulberg II, Lahore");
		expect(txt).toContain("---- Review request (Urdu) ----");
		expect(pages[0]!.body).toContain('dir="rtl"');
		await expect(kits.open(order.id, "..\\..\\rozi.db")).rejects.toThrow(KitError);
	});
});

describe("WhatsApp Business kit (TASK-085)", () => {
	it("catalogue prices come from the owner; a wrong price goes back; [ADDRESS] gets the address", async () => {
		const { kits, order, fake } = await setup("whatsapp-setup", [reply(W_PLANTED), reply(W_GOOD)]);
		kits.save(order.id, KitWork.parse({ facts: W_FACTS }));
		const v = await kits.write(order.id);
		const repair = fake.seen[0]!.problems[0]!.join("\n");
		expect(repair).toMatch(/"qr-prices": It has Rs 4,000, which is not a catalogue price/);
		expect(repair).toMatch(/"item-2": Write no price in a catalogue line/);
		expect(fake.seen[0]!.prompt).not.toMatch(/1234567|Shop 12/);
		expect(v.blockers).toEqual([]);
		expect(v.work.pieces.find((p) => p.key === "qr-location")!.text).toBe("Our shop: Shop 12, Main Market, Gulberg II, Lahore");
		expect(v.fixed.find((x) => x.label === "Catalogue (name, price)")!.text).toBe("Screen change (Samsung A series) - Rs 4,500\nPhone cover - Rs 500");
		expect(v.steps.join(" ")).toMatch(/6-digit code/);
	});

	it("a new catalogue item needs a new write; banned goods get a check; bad item lines block", async () => {
		const { kits, order } = await setup("whatsapp-setup", [reply(W_GOOD)]);
		kits.save(order.id, KitWork.parse({ facts: W_FACTS }));
		const w = (await kits.write(order.id)).work;
		const more = kits.save(order.id, { ...w, facts: { ...W_FACTS, items: `${W_FACTS.items}\nCharger | 900` } });
		expect(more.blockers).toContain("The list of services or items changed. Click Write kit again.");
		expect(more.checks.join(" ")).toMatch(/facts changed after Rozi wrote/);
		// A wrong price in the owner's own text blocks Make (as in social posts). A fridge (فریج) is not "free" (فری).
		const typed = kits.save(order.id, { ...w, pieces: w.pieces.map((p) => (p.key === "qr-prices" ? { ...p, text: "Screen change: Rs 3,999." } : p.key === "greeting-ur" ? { ...p, text: "خوش آمدید! فریج اور فریش جوس نہیں، فون ٹھیک کرتے ہیں۔" } : p)) });
		expect(typed.blockers.join(" ")).toMatch(/Quick reply \/prices: It has Rs 3,999, which is not a catalogue price/);
		expect(typed.checks.join(" ")).not.toMatch(/"free"/);
		const pharm = kits.save(order.id, { ...w, facts: { ...W_FACTS, sells: "Medicine and baby milk", items: "Panadol tablets | abc" } });
		expect(pharm.checks.join(" ")).toMatch(/commerce policy/);
		expect(pharm.blockers.join(" ")).toMatch(/Catalogue line 1/);
		expect(parseItems("Cover | 500 | blue\nBag")).toEqual([
			{ name: "Cover", price: 500, note: "blue", bad: false },
			{ name: "Bag", price: null, note: "", bad: false },
		]);
	});
});

describe("Property listing (TASK-087)", () => {
	it("a listing from the given facts only: an invented room count, corner, number word and price go back", async () => {
		const { kits, order, fake, root } = await setup("property", [reply(P_PLANTED), reply(P_GOOD)]);
		kits.save(order.id, KitWork.parse({ facts: P_FACTS }));
		const v = await kits.write(order.id);
		const seen = fake.seen[0]!;
		expect(seen.prompt).not.toMatch(/18500000|Imran|1234567/);
		const repair = seen.problems[0]!.join("\n");
		expect(repair).toMatch(/"body": Write no price/);
		expect(repair).toMatch(/"body": Write numbers in digits/);
		expect(repair).toMatch(/"body": It says "corner", but the facts do not/);
		expect(repair).toMatch(/"body": It has the number\(s\) 4, 1\.85/);
		expect(v.blockers).toEqual([]);
		expect(v.fixed.find((x) => x.label === "Price")!.text).toBe("Rs 18,500,000 (1.85 crore)");
		expect(v.fixed.find((x) => x.label === "Contact")!.text).toBe("Imran, 0300 1234567");
		const made = await kits.make(order.id);
		expect(made.files[0]!.name).toBe("Property listing - 5 marla House Block C Wapda Town Lahore.txt");
		const txt = readFileSync(join(root, "customers", order.id, made.files[0]!.name), "utf8");
		expect(txt).toContain("Rs 18,500,000 (1.85 crore)");
	});

	it("the owner's text gets the same fact checks; a missing price blocks; Urdu words count as whole words", async () => {
		const { kits, order } = await setup("property", [reply(P_GOOD)]);
		kits.save(order.id, KitWork.parse({ facts: P_FACTS }));
		const w = (await kits.write(order.id)).work;
		const typed = kits.save(order.id, { ...w, pieces: w.pieces.map((p) => (p.key === "body-ur" ? { ...p, text: `${p.text} مسجد کے قریب۔` } : p)) });
		expect(typed.checks.join(" ")).toMatch(/Description \(Urdu\): It says "mosque"/);
		const facts = { ...P_FACTS, features: "Double storey\nGas, electricity and water connected" };
		const parking = kitProblems("property", { facts, pieces: [{ key: "title", label: "T", text: "پارکنگ والا گھر", max: 70, lang: "ur" }] } as never, null);
		expect(parking.checks.join(" ")).not.toMatch(/"park"/);
		expect(parking.checks.join(" ")).toMatch(/parking \/ garage/);
		expect(kits.save(order.id, { ...w, facts: { ...P_FACTS, price: "" } }).blockers).toContain("Type: Price in rupees.");
		// A count must match its own fact: 5 is in the facts (5 marla), but there are 3 bedrooms.
		const five = kitProblems("property", { facts: P_FACTS, pieces: [{ key: "status", label: "S", text: "House with 5 bedrooms and 3 baths, 5 marla.", max: 300, lang: "en" }] } as never, null);
		expect(five.checks.join(" ")).toMatch(/It says "5 bedrooms", but the bedrooms fact is "3"/);
		expect(five.checks.join(" ")).not.toMatch(/baths|marla"/);
		const ur = kitProblems("property", { facts: P_FACTS, pieces: [{ key: "title-ur", label: "U", text: "۴ بیڈروم والا گھر", max: 70, lang: "ur" }] } as never, null);
		expect(ur.checks.join(" ")).toMatch(/bedrooms fact is "3"/);
		expect(lakhCrore(8_500_000)).toBe("85 lakh");
		expect(lakhCrore(45_000)).toBe("");
	});

	it("refuses other orders and a refused request before any AI call", async () => {
		const { kits, orders, fake } = await setup("property", [], "List my house");
		const cv = orders.create({ customerName: "X", customerContact: null, service: "cv", request: "cv", pricePkr: 500 });
		expect(() => kits.get(cv.id)).toThrow(/not a Google profile, WhatsApp Business or property order/);
		const order2 = orders.create({ customerName: "Y", customerContact: null, service: "property", request: "List my flat", pricePkr: 500 });
		await expect(kits.write(order2.id)).rejects.toThrow(/Type: /);
		expect(fake.seen).toHaveLength(0);
		expect(Object.values(kitChannels).map((c) => c.name)).toEqual(["kits:get", "kits:save", "kits:write", "kits:make", "kits:open"]);
	});
});
