import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { KIT_INFO, KitWork, type KitFile, type KitId, type KitPiece, type KitView } from "@shared/ipc/kits";
import type { Order } from "@shared/models";
import { refusalText, TRUTH_RULES } from "@shared/orders/rules";
import type { AiService } from "../ai/service";
import { describeIssues, extractJson, jsonInstructions, type Check } from "../ai/structured";
import type { createRepos } from "../db/repos";
import { escapeHtml, type PageInput } from "../render/page";
import type { Rendered } from "../render/render";
import { numbersIn, safeName } from "./cv";
import { amountsIn, hasLongNumber } from "./sales-kit";
import { LINK, percentsIn, ur } from "./social";
import { englishNames, norm } from "./translation";

/**
 * Text kits (Epic 3B): Google Business Profile (TASK-084), WhatsApp Business app (TASK-085), property
 * listings (TASK-087). One engine, three specs. The owner types the facts. The AI writes the pieces.
 * Code holds the rules that matter:
 * - Every number in a piece must be in the facts. Prices: only the owner's (WhatsApp items), or none at
 *   all where code writes the price (property) or the platform bans it (Google description).
 * - A claim word (best, guarantee, free, delivery, corner, near park ...) must be in the facts too.
 * - Phone and address never go to the AI. It writes [PHONE] or [ADDRESS] and code puts the fact there.
 * - Platform rules (Google, checked 2026-12-02, see PLAN.md) are blockers: no link, price or phone in
 *   the Google description, at most 750 characters, the name in one script, no incentive or gating in a
 *   review request.
 * In an AI reply each problem goes back for repair. In the owner's own text, platform rules block Make
 * and the rest are shown as checks.
 */

export class KitError extends Error {}

type Repos = ReturnType<typeof createRepos>;
type KitAi = Pick<AiService, "generateChecked" | "describeSlot">;
type Facts = Record<string, string>;

const URDU = /[؀-ۿ]/;
const GAP = /\[ADD:[^\]]*\]/gi;
const rs = (n: number) => `Rs ${n.toLocaleString("en")}`;
const lines = (s: string | undefined) =>
	(s ?? "")
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
const fact = (facts: Facts, k: string) => (facts[k] ?? "").trim();
const wholeNumber = (s: string) => {
	const n = Number(s.replace(/[,\s]|rs\.?|pkr|\/-/gi, ""));
	return Number.isInteger(n) && n > 0 && n <= 10_000_000_000 ? n : null;
};

/** Placeholders the AI may write. Code puts the fact in their place. */
const PLACEHOLDERS: [string, string][] = [
	["[ADDRESS]", "address"],
	["[PHONE]", "phone"],
	["[WEBSITE]", "website"],
];

/** An English pattern, or one of these Urdu words as a whole word (not inside a longer word: "فری" is not in "فریج"). */
const claim = (en: string, ...urdu: string[]) => new RegExp([en, ...urdu.map((w) => `(?<![\\u0600-\\u06FF])${w}(?![\\u0600-\\u06FF])`)].join("|"), "i");

/** Claims about the shop. In a piece, each must be in the facts too. */
const CLAIMS: [string, RegExp][] = [
	["best / No. 1", claim("\\bbest\\b|\\bno\\.?\\s*1\\b|\\bnumber one\\b|#1\\b|\\btop[- ]rated\\b", "بہترین", "نمبر ون")],
	["cheapest / lowest price", claim("\\bcheapest\\b|\\blowest\\b|\\baffordable\\b", "سب سے سستا", "سب سے سستی", "سستے")],
	["guarantee / warranty", claim("\\bguarant|\\bwarrant", "گارنٹی", "وارنٹی", "ضمانت")],
	["free", claim("(?<!feel )\\bfree\\b(?! to\\b)", "مفت", "فری")],
	["award / certified", claim("\\baward|\\bcertified\\b|\\bcertificate|\\blicen[cs]ed\\b")],
	["experience", claim("\\bexperience[ds]?\\b|\\bexpert|\\bspecialist", "تجربہ", "تجربے", "ماہر")],
	["trusted / famous", claim("\\btrusted\\b|\\bfamous\\b|\\bwell[- ]known\\b|\\bpopular\\b|\\breliable\\b", "مشہور", "بھروسہ", "قابل اعتماد")],
	["quality", claim("\\b(?:high[- ])?quality\\b|\\bpremium\\b|\\bprofessional\\b", "معیاری", "اعلیٰ")],
	["original / genuine", claim("\\boriginal\\b|\\bgenuine\\b|\\bauthentic\\b", "اصلی", "اوریجنل")],
	["delivery", claim("\\bdeliver", "ڈیلیوری")],
	["24/7 / same day / fast", claim("24\\s*\\/\\s*7|\\bsame[- ]day\\b|\\binstant|\\bquick(?:ly)?\\b|\\bfast\\b", "فوری")],
	["reviews / ratings", claim("\\breviews?\\b|\\bratings?\\b|\\bstars?\\b|\\bhappy customers\\b|\\bcustomers love\\b", "ریویو", "ریٹنگ")],
];


/** Property facts a listing may only state when the owner gave them. */
const PROPERTY_CLAIMS: [string, RegExp][] = [
	["corner", claim("\\bcorner\\b", "کارنر")],
	["park", claim("\\bpark\\b(?!ing)", "پارک")],
	["near / nearby", claim("\\bnear(by)?\\b|\\bclose to\\b|\\bwalking distance\\b|\\bminutes? (from|to|away)\\b", "قریب", "نزدیک")],
	["main road / boulevard", claim("\\bmain (road|boulevard)\\b|\\bboulevard\\b|\\bhighway\\b", "مین روڈ")],
	["mosque", claim("\\bmosque\\b|\\bmasjid\\b", "مسجد")],
	["school / hospital / market", claim("\\bschool\\b|\\bhospital\\b|\\bmarket\\b|\\bmall\\b", "اسکول", "سکول", "ہسپتال", "مارکیٹ")],
	["furnished", claim("\\bfurnished\\b", "فرنشڈ", "فرنیچر")],
	["possession", claim("\\bpossession\\b", "قبضہ")],
	["registry / transfer / approved", claim("\\bregistry\\b|\\btransfer\\b|\\bapproved\\b|\\bnoc\\b|\\bleased?\\b|\\bmutation\\b", "رجسٹری", "ٹرانسفر", "منظور", "منظورشدہ")],
	["gas / electricity / water", claim("\\bgas\\b|\\belectricity\\b|\\bwater\\b|\\bsui\\b", "گیس", "بجلی", "پانی")],
	["solar", claim("\\bsolar\\b", "سولر")],
	["lift", claim("\\blift\\b|\\belevator\\b", "لفٹ")],
	["parking / garage", claim("\\bparking\\b|\\bgarage\\b|\\bcar porch\\b", "پارکنگ", "گیراج")],
	["basement", claim("\\bbasement\\b", "بیسمنٹ", "تہہ خانہ")],
	["servant quarter", claim("\\bservant\\b", "سرونٹ")],
	["lawn / garden", claim("\\blawn\\b|\\bgarden\\b", "لان", "باغ", "باغیچہ")],
	["gated / security", claim("\\bgated\\b|\\bsecur(e|ity)\\b|\\bguard", "سیکیورٹی", "سیکورٹی")],
	["new / renovated", claim("\\bbrand[- ]new\\b|\\bnew(ly)? (built|construct)|\\brenovat|\\bnewly\\b", "نیا", "نئی", "نیا تعمیر شدہ")],
	["loan / instalments", claim("\\bloan\\b|\\binstall?ments?\\b|\\bfinanc", "قسط", "قسطوں", "قرض")],
	["negotiable / urgent", claim("\\bnegotiable\\b|\\burgent|\\bdemand\\b|\\bfinal price\\b", "قابل مذاکرات", "فوری")],
	["investment / rental income", claim("\\binvestment\\b|\\brental income\\b", "سرمایہ کاری")],
	["storey", claim("\\bstor(e)?y\\b|\\bstories\\b|\\bfloors?\\b", "منزل", "منزلہ")],
];

/** Capitalised words that are not facts about the shop or property. */
const COMMON_NAMES = new Set(
	"google maps whatsapp business pakistan rs pkr urdu english monday tuesday wednesday thursday friday saturday sunday mon tue wed thu fri sat sun january february march april may june july august september october november december eid ramadan marla marlas kanal kanals sq ft am pm ok jazzcash easypaisa raast".split(" "),
);

const NUMBER_WORD = /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(bed|bath|room|storey|story|floor|kitchen|lounge|drawing|car|marla|kanal|minute|km)/i;

/* ---------- specs ---------- */

interface PlanItem {
	key: string;
	label: string;
	max: number;
	lang: "en" | "ur";
	/** What the AI writes, for the prompt. */
	ask: string;
}

interface Spec {
	plan(facts: Facts): PlanItem[];
	fixed(facts: Facts): { label: string; text: string }[];
	steps: string[];
	system: string;
	/** Facts the AI may see, as prompt lines. */
	prompt(facts: Facts): string[];
	/** Blockers in the facts (missing or against a platform rule). */
	factBlockers(facts: Facts): string[];
	factChecks(facts: Facts): string[];
	/** Platform rules for one piece. These block Make even in the owner's own text. */
	hard(p: Pick<KitPiece, "key" | "text" | "max">, facts: Facts): string[];
	/** Extra fact rules for one piece. AI: repair. Owner: a check. */
	soft(p: Pick<KitPiece, "key" | "text">, facts: Facts): string[];
	fileTitle(facts: Facts, o: Order): string;
	names: boolean;
}

const required = (kit: KitId, facts: Facts) => KIT_INFO[kit].fields.filter((x) => x.required && !fact(facts, x.key)).map((x) => `Type: ${x.label.replace(/\s*\(.*\)$/, "")}.`);

const INCENTIVE = /\bdiscount|(?<!feel )\bfree\b(?! to\b)|\bgift|\breward|\bprize|\bcoupon|\bvoucher|\bcashback|\b\d+\s*%|\boff\b|\bin return\b|\bif you(?:'re| are| were)? (?:happy|satisfied|pleased|liked|loved|enjoyed)\b|\bonly (if|happy)\b|\b5[- ]?stars?\b|\bfive[- ]stars?\b|\bpositive review|\bgood review|رعایت|ڈسکاؤنٹ|تحفہ|انعام|مفت|فائیو سٹار|5 سٹار|اچھا ریویو|مثبت|اگر آپ (?:خوش|مطمئن)/i;

const GOOGLE: Spec = {
	plan(facts) {
		const svc = lines(facts.services).slice(0, 10);
		return [
			{ key: "description", label: "Description (From the business)", max: 750, lang: "en", ask: "What the shop does, for whom, in which area, and what makes it useful, from the facts only. 400 to 700 characters. No price, offer, percentage, link, email or phone." },
			{ key: "categories", label: "Category ideas (pick the nearest in Google's list)", max: 300, lang: "en", ask: "Line 1: 'Primary: ' and one category for the core business. Line 2: 'Additional: ' and at most 3 more, comma separated, only for things the facts say the shop does. Use as few as you can." },
			...svc.map((s, i) => ({ key: `svc-${i + 1}`, label: `Service: ${s}`, max: 250, lang: "en" as const, ask: `One or two sentences about the service "${s}", from the facts only. No price.` })),
			{ key: "review-en", label: "Review request (English)", max: 400, lang: "en", ask: "A short WhatsApp message the shop sends to EVERY customer after a sale. Thank them and ask for an honest review on Google. Put [REVIEW LINK] where the link goes. No gift, discount or reward, and do not ask for 5 stars or only good reviews." },
			{ key: "review-ur", label: "Review request (Urdu)", max: 400, lang: "ur", ask: "The same review request in Urdu script, with [REVIEW LINK]." },
		];
	},
	fixed(facts) {
		const out = [
			{ label: "Business name", text: fact(facts, "name") },
			{ label: "Address", text: fact(facts, "address") },
			{ label: "Opening hours", text: lines(facts.hours).join("\n") },
			{ label: "Phone", text: fact(facts, "phone") },
			{ label: "Website", text: fact(facts, "website") },
			{ label: "Services", text: lines(facts.services).slice(0, 10).join("\n") },
		];
		return out.filter((x) => x.text);
	},
	steps: [
		"The shop owner signs in with the shop's own Google account on their own phone or computer, at google.com/business. You never ask for their password.",
		"Type the business name exactly as on the signboard, in one language. Google does not allow extra words, a city, a phone number or the same name in two scripts.",
		"Pick the primary category nearest to Rozi's idea from Google's own list. Add as few other categories as you can.",
		"Google asks the shop to verify (for example by video, call, SMS or email). Only the shop does this. Never ask for the code.",
		"The shop stays the primary owner. If the shop wants your help later, they can add your Google account as a manager. (This is Rozi's advice, not a Google rule.)",
		"Paste the description, the services, the opening hours and the phone. Put the map pin on the shop's door.",
		"Reviews: the shop sends the review request to every customer in the same way. No gifts, discounts or rewards for a review, no asking only happy customers, and no reviews written by the shop, by you or by Rozi. Google bans all of these.",
	],
	system: [
		"You write the text for a small shop's Google Business Profile in Pakistan. A Rozi owner gives it to the shop, and the shop pastes it.",
		"Google rules (code checks these): the description has no link, no price, no offer or percentage, no phone and no email. It talks about the business, not sales.",
		"Do not write the address, the opening hours or the phone: Rozi adds them from the shop's facts.",
		"Write plain, friendly English for local customers. No 'best', 'No. 1', 'trusted', 'guaranteed', 'free', 'fast' or 'years of experience' unless the facts say it.",
		"No em dashes.",
	].join("\n"),
	prompt(facts) {
		return [
			`Shop name: ${fact(facts, "name")}`,
			`Kind of shop: ${fact(facts, "kind")}`,
			`Area: ${fact(facts, "area")}`,
			`What the shop sells or does: ${fact(facts, "sells")}`,
			lines(facts.services).length ? `Services: ${lines(facts.services).slice(0, 10).join("; ")}` : "",
			fact(facts, "extra") ? `Other facts: ${fact(facts, "extra")}` : "",
		];
	},
	factBlockers(facts) {
		const b = required("google-profile", facts);
		const name = fact(facts, "name");
		if (URDU.test(name) && /[A-Za-z]/.test(name)) b.push("Write the business name in one script only (Google rule). Not English and Urdu together.");
		if (hasLongNumber(name) || LINK.test(name)) b.push("The business name may not have a phone number or a link (Google rule).");
		if (/[®™©]/.test(name)) b.push("Remove ® or ™ from the business name (Google rule).");
		if (lines(facts.services).length > 10) b.push("Type 10 services at most.");
		return b;
	},
	factChecks(facts) {
		const c: string[] = [];
		const name = fact(facts, "name");
		if (/\b[A-Z]{5,}\b/.test(name)) c.push("The business name has a word in capitals. Google allows that only when the signboard has it so.");
		if (/\b(best|no\.?\s*1|cheap|sale|discount|lahore|karachi|islamabad|rawalpindi)\b/i.test(name)) c.push("The business name looks like it has a tagline or a city. Google allows only the real name.");
		return c;
	},
	hard(p) {
		const out: string[] = [];
		if (p.key === "description") {
			if (p.text.length > 750) out.push(`The description has ${p.text.length} characters. Google allows 750.`);
			if (amountsIn(p.text).length || percentsIn(p.text).length) out.push("The description has a price or an offer. Google does not allow them there.");
			if (LINK.test(p.text)) out.push("The description has a link or an email. Google does not allow links there.");
			if (hasLongNumber(p.text) || /\[(?:PHONE|WEBSITE|ADDRESS)\]/.test(p.text)) out.push("The description has a phone number, a website or the address. Google has their own fields; leave them out.");
		}
		if (p.key.startsWith("review-")) {
			if (INCENTIVE.test(p.text)) out.push(`${p.key === "review-ur" ? "The Urdu" : "The"} review request offers something or asks for good reviews only. Google bans incentives and asking only happy customers.`);
			if (!p.text.includes("[REVIEW LINK]")) out.push(`Put [REVIEW LINK] in the ${p.key === "review-ur" ? "Urdu " : ""}review request.`);
		}
		return out;
	},
	soft(p) {
		if (p.key !== "description" && !p.key.startsWith("svc-")) return [];
		return amountsIn(p.text).length ? ["Write no price."] : [];
	},
	fileTitle: (facts, o) => fact(facts, "name") || o.customerName,
	names: true,
};

/** "Screen change | 4500 | 1 hour" → name, price, note. */
export function parseItems(text: string | undefined): { name: string; price: number | null; note: string; bad: boolean }[] {
	return lines(text).map((l) => {
		const [name = "", price = "", ...note] = l.split("|").map((x) => x.trim());
		const n = price ? wholeNumber(price) : null;
		return { name, price: n, note: note.join(" | "), bad: !name || (!!price && n === null) };
	});
}

const QUICK = [
	["qr-hours", "/hours", "When the shop is open, from the opening hours."],
	["qr-location", "/location", "Where the shop is. Write [ADDRESS] for the address. It is the full address: do not add the area or city after it."],
	["qr-prices", "/prices", "How to see prices: the catalogue, or ask for an item. Only the catalogue prices, if any."],
	["qr-order", "/order", "How to order: what to send in the chat."],
	["qr-payment", "/payment", "How to pay, from the payment facts. No account numbers."],
	["qr-thanks", "/thanks", "Thank you after an order."],
] as const;

const COMMERCE = /\bmedicine|\btablets?\b|\bpharmac|\bsyrup|\bcigarette|\btobacco|\bvape|\bnaswar|\balcohol|\bliquor|\bwine\b|\bbeer\b|\bweapon|\bgun|\bpistol|\bammo|\bbullets?\b|\blottery|\bbetting|\bgambl|\bloan|\bprize bond|دوائی|دوا\b|سگریٹ|تمباکو|اسلحہ|جوا/i;

const WHATSAPP: Spec = {
	plan(facts) {
		const items = parseItems(facts.items).slice(0, 30);
		return [
			{ key: "about", label: "About (short line)", max: 139, lang: "en", ask: "One short line for the About field." },
			{ key: "description", label: "Business description", max: 256, lang: "en", ask: "What the shop sells, where, and how to order on WhatsApp. 2 or 3 sentences." },
			{ key: "greeting", label: "Greeting message (English)", max: 300, lang: "en", ask: "The first message a new customer gets: welcome, what the shop can help with, ask what they need." },
			{ key: "greeting-ur", label: "Greeting message (Urdu)", max: 300, lang: "ur", ask: "The same greeting in Urdu script." },
			{ key: "away", label: "Away message (English)", max: 300, lang: "en", ask: "Sent when the shop is closed: thanks, the shop is closed now, it opens again at the opening hours, and will reply then." },
			{ key: "away-ur", label: "Away message (Urdu)", max: 300, lang: "ur", ask: "The same away message in Urdu script." },
			...QUICK.map(([key, short, ask]) => ({ key, label: `Quick reply ${short}`, max: 500, lang: "en" as const, ask })),
			...items.map((it, i) => ({ key: `item-${i + 1}`, label: `Catalogue: ${it.name}`, max: 200, lang: "en" as const, ask: `One or two lines that describe "${it.name}"${it.note ? ` (${it.note})` : ""}. No price: the app shows it.` })),
			...[1, 2, 3, 4, 5].map((n) => ({ key: `faq-${n}`, label: `FAQ ${n}`, max: 400, lang: "en" as const, ask: "A question customers often ask this shop, and the answer from the facts. Format: 'Q: ...' then a new line 'A: ...'." })),
		];
	},
	fixed(facts) {
		const items = parseItems(facts.items).slice(0, 30);
		return [
			{ label: "Business name", text: fact(facts, "name") },
			{ label: "Address", text: fact(facts, "address") },
			{ label: "Business hours", text: lines(facts.hours).join("\n") },
			{ label: "Catalogue (name, price)", text: items.map((it) => `${it.name}${it.price ? ` - ${rs(it.price)}` : ""}`).join("\n") },
			{ label: "Labels (suggested)", text: "New customer\nNew order\nPending payment\nPaid\nOrder complete" },
			{ label: "Quick reply shortcuts", text: QUICK.map(([, s]) => s).join("  ") },
		].filter((x) => x.text);
	},
	steps: [
		"Install WhatsApp Business (the free app, not the WhatsApp API) from the Play Store on the shop's own phone, with the shop's number.",
		"WhatsApp sends a 6-digit code to that phone. Only the shop types it. Nobody sends the code to anyone, you too.",
		"Business tools > Business profile: paste the description and the About line. Type the address and the business hours.",
		"Business tools > Greeting message and Away message: paste one of the two languages.",
		"Business tools > Quick replies: add each shortcut with its message. If the app refuses a long text, make it shorter there.",
		"Business tools > Catalogue: add each item with a photo the shop takes, its name, its price and the line from this kit.",
		"Labels: add the suggested labels to sort chats.",
		"Message only people who asked the shop. No bulk messages, and stop when a customer asks you to stop.",
	],
	system: [
		"You write the text for a small shop's free WhatsApp Business app in Pakistan. A Rozi owner gives it to the shop.",
		"Plain, warm, short messages for local customers. English, and Urdu script where asked (not Roman Urdu).",
		"Use only the prices in the catalogue facts. Catalogue item lines have no price: the app shows it.",
		"No phone number, account number, IBAN, email or link. Write [ADDRESS] where the address goes; Rozi adds it.",
		"No 'best', 'No. 1', 'guaranteed', 'free', 'fast' or 'home delivery' unless the facts say it.",
		"No em dashes. No engagement bait.",
	].join("\n"),
	prompt(facts) {
		const items = parseItems(facts.items).slice(0, 30);
		return [
			`Shop name: ${fact(facts, "name")}`,
			`Area: ${fact(facts, "area")}`,
			`What the shop sells or does: ${fact(facts, "sells")}`,
			`Opening hours: ${lines(facts.hours).join("; ")}`,
			items.length ? `Catalogue: ${items.map((it) => `${it.name}${it.price ? ` (${rs(it.price)})` : ""}${it.note ? ` [${it.note}]` : ""}`).join("; ")}` : "",
			fact(facts, "payment") ? `Payment: ${fact(facts, "payment")}` : "",
			fact(facts, "delivery") ? `Delivery or pickup: ${fact(facts, "delivery")}` : "",
			fact(facts, "extra") ? `Other facts: ${fact(facts, "extra")}` : "",
		];
	},
	factBlockers(facts) {
		const b = required("whatsapp-setup", facts);
		const items = parseItems(facts.items);
		if (items.length > 30) b.push("Type 30 catalogue items at most.");
		items.forEach((it, i) => it.bad && b.push(`Catalogue line ${i + 1}: write "name | price | note". The price is a whole number of rupees.`));
		if (hasLongNumber(fact(facts, "payment"))) b.push("Remove the account number from Payment. Customers get it in the chat.");
		return b;
	},
	factChecks(facts) {
		return COMMERCE.test(`${fact(facts, "sells")}\n${facts.items ?? ""}`)
			? ["WhatsApp's commerce policy bans some goods: medicine, tobacco, weapons, alcohol, gambling, loans and more. Do not put them in the catalogue."]
			: [];
	},
	/** Prices block Make, as in social posts: the shop's customers see them. */
	hard(p, facts) {
		const items = parseItems(facts.items);
		const prices = new Set(items.map((it) => it.price).filter((n): n is number => !!n));
		const amounts = amountsIn(p.text);
		if (p.key.startsWith("item-")) return amounts.length ? ["Write no price in a catalogue line. The app shows it."] : [];
		const bad = [...new Set(amounts.filter((a) => !prices.has(a)))];
		return bad.length ? [`It has ${bad.map(rs).join(", ")}, which is not a catalogue price.`] : [];
	},
	soft() {
		return [];
	},
	fileTitle: (facts, o) => fact(facts, "name") || o.customerName,
	names: false,
};

/** 18500000 → "1.85 crore". 8500000 → "85 lakh". */
export function lakhCrore(n: number): string {
	const t = (x: number) => String(Math.round(x * 100) / 100);
	if (n >= 10_000_000) return `${t(n / 10_000_000)} crore`;
	if (n >= 100_000) return `${t(n / 100_000)} lakh`;
	return "";
}

const PROPERTY: Spec = {
	plan: () => [
		{ key: "title", label: "Title (English)", max: 70, lang: "en", ask: "A listing title: size, type, purpose and area, from the facts. No price." },
		{ key: "body", label: "Description (English)", max: 1200, lang: "en", ask: "The listing text for OLX or Zameen: the facts as short paragraphs or lines. Only the given facts. No price and no contact: Rozi adds them." },
		{ key: "title-ur", label: "Title (Urdu)", max: 70, lang: "ur", ask: "The title in Urdu script." },
		{ key: "body-ur", label: "Description (Urdu)", max: 1500, lang: "ur", ask: "The description in Urdu script, the same facts." },
		{ key: "status", label: "WhatsApp Status text", max: 300, lang: "en", ask: "2 or 3 short lines for WhatsApp Status, from the facts. No price and no phone." },
	],
	fixed(facts) {
		const price = wholeNumber(fact(facts, "price"));
		const rent = /rent|کرای/i.test(fact(facts, "purpose"));
		return [
			{ label: "For", text: fact(facts, "purpose") },
			{ label: "Type", text: fact(facts, "type") },
			{ label: "Where", text: fact(facts, "area") },
			{ label: "Size", text: fact(facts, "size") },
			{ label: rent ? "Rent a month" : "Price", text: price ? `${rs(price)}${lakhCrore(price) ? ` (${lakhCrore(price)})` : ""}` : "" },
			{ label: "Bedrooms", text: fact(facts, "beds") },
			{ label: "Bathrooms", text: fact(facts, "baths") },
			{ label: "Papers", text: fact(facts, "papers") },
			{ label: "Contact", text: [fact(facts, "contact"), fact(facts, "phone")].filter(Boolean).join(", ") },
		].filter((x) => x.text);
	},
	steps: [
		"Read every fact with the property owner before you post: size, price, area, rooms, papers and contact.",
		"On OLX or Zameen, type the price, size and contact in their own fields from the key facts. Paste the title and the description.",
		"Use only photos of this property, from the owner. The listing says nothing the owner did not say.",
	],
	system: [
		"You write property listings for Pakistan (OLX, Zameen, WhatsApp). A Rozi owner posts them for a property owner or agent.",
		"Use ONLY the facts given. Do not add a feature, a nearby place, a road, a direction, a condition, papers or a selling point that is not in the facts.",
		"Write numbers in digits (3 bedrooms, not three bedrooms). Use only the numbers in the facts.",
		"Do not write the price or any contact: Rozi adds them. Do not write 'negotiable', 'urgent', 'investment' unless the facts say it.",
		"English, and Urdu script where asked. Plain words. No em dashes.",
	].join("\n"),
	prompt(facts) {
		return [
			`Purpose: ${fact(facts, "purpose")}`,
			`Type: ${fact(facts, "type")}`,
			`Where: ${fact(facts, "area")}`,
			`Size: ${fact(facts, "size")}`,
			fact(facts, "beds") ? `Bedrooms: ${fact(facts, "beds")}` : "",
			fact(facts, "baths") ? `Bathrooms: ${fact(facts, "baths")}` : "",
			lines(facts.features).length ? `Features:\n${lines(facts.features).map((x) => `- ${x}`).join("\n")}` : "Features: none given",
			fact(facts, "papers") ? `Papers and possession: ${fact(facts, "papers")}` : "",
		];
	},
	factBlockers(facts) {
		const b = required("property", facts);
		if (fact(facts, "price") && !wholeNumber(fact(facts, "price"))) b.push("Type the price as a whole number of rupees, for example 18500000.");
		for (const k of ["beds", "baths"]) if (fact(facts, k) && !/^\d{1,2}$/.test(fact(facts, k))) b.push(`Type ${k === "beds" ? "bedrooms" : "bathrooms"} as a number.`);
		return b;
	},
	factChecks: () => [],
	hard: () => [],
	soft(p, facts) {
		const out: string[] = [];
		if (amountsIn(p.text).length || /\blakh\b|\bcrore\b|\bcrores\b|لاکھ|کروڑ/i.test(p.text)) out.push("Write no price. Rozi adds it.");
		if (NUMBER_WORD.test(p.text)) out.push("Write numbers in digits (3 bedrooms, not three bedrooms).");
		// A count must match its own fact: "5 bedrooms" is wrong when bedrooms is 3, even if size is 5 marla.
		const digits = (s: string) => s.replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
		const text = digits(p.text);
		const pairs: [string, RegExp, string][] = [
			["bedrooms", /(\d+)\s*(?:-\s*)?(?:bed(?:room)?s?\b|بیڈ|بیڈروم|کمرے|کمروں)/gi, fact(facts, "beds")],
			["bathrooms", /(\d+)\s*(?:-\s*)?(?:bath(?:room)?s?\b|باتھ|غسل)/gi, fact(facts, "baths")],
			["size", /(\d+(?:\.\d+)?)\s*(?:-\s*)?(?:marlas?\b|kanals?\b|sq\.?\s*ft\b|square feet\b|مرلہ|مرلے|کنال)/gi, fact(facts, "size")],
		];
		for (const [what, re, given] of pairs)
			for (const m of text.matchAll(re)) {
				const ok = what === "size" ? numbersIn(given).includes(m[1]!) : m[1] === given;
				if (!ok) out.push(`It says "${m[0].trim()}", but the ${what} fact is "${given || "not given"}".`);
			}
		const src = aiFactsText("property", facts);
		for (const [word, re] of PROPERTY_CLAIMS) if (re.test(p.text) && !re.test(src)) out.push(`It says "${word}", but the facts do not.`);
		return out;
	},
	fileTitle: (facts, o) => [fact(facts, "size"), fact(facts, "type"), fact(facts, "area")].filter(Boolean).join(" ") || o.customerName,
	names: true,
};

const SPECS: Record<KitId, Spec> = { "google-profile": GOOGLE, "whatsapp-setup": WHATSAPP, property: PROPERTY };

/** The facts the AI may see, as one text. */
function aiFactsText(kit: KitId, facts: Facts): string {
	return KIT_INFO[kit].fields
		.filter((x) => x.toAi)
		.map((x) => fact(facts, x.key))
		.join("\n");
}
const allFactsText = (facts: Facts) => Object.values(facts).join("\n");

/**
 * Fact problems in one piece: numbers, claim words, names, links, phones, length, script.
 * `ai`: the text is an AI reply (placeholders not yet filled).
 */
export function pieceProblems(kit: KitId, p: Pick<KitPiece, "key" | "text" | "max" | "lang">, facts: Facts): { hard: string[]; soft: string[] } {
	const spec = SPECS[kit];
	const hard = spec.hard(p, facts);
	const soft = spec.soft(p, facts);
	const text = p.text;
	const all = allFactsText(facts);
	const allowed = new Set(numbersIn(all).map((n) => String(Number(n))));
	const bad = [...new Set(numbersIn(text.replace(/\[[A-Z ]+\]/g, " ")).filter((n) => Number(n) !== 0 && !allowed.has(String(Number(n)))))];
	if (bad.length) soft.push(`It has the number(s) ${bad.join(", ")}, which the facts do not have.`);
	const src = aiFactsText(kit, facts);
	if (!p.key.startsWith("review-")) for (const [word, re] of CLAIMS) if (re.test(text) && !re.test(src)) soft.push(`It says "${word}", but the facts do not.`);
	if (spec.names && p.lang === "en") {
		const has = (w: string) => ` ${norm(all)} `.includes(` ${norm(w)} `) || COMMON_NAMES.has(norm(w));
		for (const name of englishNames(text.replace(/\[[A-Z ]+\]/g, " . "))) if (!norm(name).split(" ").every(has)) soft.push(`It has the name "${name}", which the facts do not have.`);
	}
	if (LINK.test(text.replace(/\[[A-Z ]+\]/g, " ")) && !hard.some((h) => /link/.test(h))) soft.push("It has a link or an email. Remove it.");
	const longNums = text.replace(/\[[A-Z ]+\]/g, " ");
	if (hasLongNumber(longNums) && !hard.some((h) => /phone/.test(h)) && !(fact(facts, "phone") && longNums.replace(/\D/g, "").includes(fact(facts, "phone").replace(/\D/g, "")))) soft.push("It has a phone, account or IBAN number. Write [PHONE] instead.");
	if (text.includes("—")) soft.push("It has an em dash. Use a full stop or a comma.");
	if (p.lang === "ur" && text.trim() && !URDU.test(text)) soft.push("Write it in Urdu script.");
	if (text.length > p.max && !hard.some((h) => /characters/.test(h))) soft.push(`It has ${text.length} characters. Keep it to ${p.max}.`);
	return { hard, soft };
}

export function kitProblems(kit: KitId, w: KitWork, writtenFrom: string | null): { blockers: string[]; checks: string[] } {
	const spec = SPECS[kit];
	const blockers = spec.factBlockers(w.facts);
	const checks = spec.factChecks(w.facts);
	if (!w.pieces.length) {
		blockers.push("Click Write kit.");
		return { blockers, checks };
	}
	const plan = spec.plan(w.facts).map((x) => x.key);
	if (plan.join() !== w.pieces.map((p) => p.key).join()) blockers.push("The list of services or items changed. Click Write kit again.");
	for (const p of w.pieces) {
		if (!p.text.trim()) {
			blockers.push(`${p.label} is empty.`);
			continue;
		}
		for (const g of p.text.match(GAP) ?? []) blockers.push(`${p.label}: fill or remove ${g}.`);
		for (const [ph, key] of PLACEHOLDERS) if (p.text.includes(ph)) blockers.push(`${p.label}: ${fact(w.facts, key) ? `put the ${key} in place of ${ph}` : `type the ${key} in the facts, or remove ${ph}`}.`);
		const { hard, soft } = pieceProblems(kit, p, w.facts);
		blockers.push(...hard.map((h) => `${p.label}: ${h}`));
		checks.push(...soft.map((s) => `${p.label}: ${s}`));
	}
	if (writtenFrom !== null && writtenFrom !== JSON.stringify(aiFacts(kit, w.facts))) checks.push("The facts changed after Rozi wrote the kit. Click Write kit again, or read each piece.");
	checks.push(kit === "property" ? "Read every fact with the property owner before you post." : "Read every piece with the shop before they paste it.");
	return { blockers, checks };
}

const aiFacts = (kit: KitId, facts: Facts) => Object.fromEntries(KIT_INFO[kit].fields.filter((x) => x.toAi).map((x) => [x.key, fact(facts, x.key)]));

const fillPlaceholders = (text: string, facts: Facts) => PLACEHOLDERS.reduce((t, [ph, key]) => (fact(facts, key) ? t.replaceAll(ph, fact(facts, key)) : t), text);

/* ---------- files ---------- */

export function kitText(kit: KitId, w: KitWork, title: string): string {
	const spec = SPECS[kit];
	const out = [`${KIT_INFO[kit].title} - ${title}`, "", "STEPS", ...spec.steps.map((s, i) => `${i + 1}. ${s}`), "", "FACTS (from the owner)"];
	for (const x of spec.fixed(w.facts)) out.push(`${x.label}:`, x.text, "");
	for (const p of w.pieces) out.push(`---- ${p.label} ----`, p.text.trim(), "");
	return out.join("\r\n");
}

export function kitPage(kit: KitId, w: KitWork, title: string): PageInput {
	const e = escapeHtml;
	const spec = SPECS[kit];
	const block = (lang: "en" | "ur", text: string) =>
		lang === "ur" ? `<div class="t ur" dir="rtl" lang="ur">${text.split("\n").map(ur).join("<br>")}</div>` : `<div class="t">${e(text).replace(/\n/g, "<br>")}</div>`;
	const body = `<div class="page">
<h1>${e(KIT_INFO[kit].title)}</h1><div class="sub">${e(title)}</div>
<h2>Steps</h2><ol>${spec.steps.map((s) => `<li>${e(s)}</li>`).join("")}</ol>
<h2>Facts from the owner</h2>${spec
		.fixed(w.facts)
		.map((x) => `<div class="p"><div class="l">${e(x.label)}</div>${block(URDU.test(x.text) && !/[A-Za-z]/.test(x.text) ? "ur" : "en", x.text)}</div>`)
		.join("")}
<h2>Text to copy</h2>${w.pieces.map((p) => `<div class="p"><div class="l">${e(p.label)}</div>${block(p.lang, p.text.trim())}</div>`).join("")}
</div>`;
	return {
		lang: "en",
		title: `${KIT_INFO[kit].title} - ${title}`,
		size: { kind: "a4" },
		lineHeight: 1.5,
		css: ".page{padding:48px 56px}h1{font-size:24px;margin:0}.sub{color:#555;margin:4px 0 18px}h2{font-size:15px;margin:22px 0 8px;border-bottom:1px solid #ddd;padding-bottom:4px}ol{margin:0;padding-left:20px;font-size:12.5px}li{margin:0 0 4px}.p{margin:0 0 12px;break-inside:avoid}.l{font-size:11px;color:#666;text-transform:uppercase;letter-spacing:.04em}.t{font-size:13.5px}.ur{font-family:'Noto Nastaliq Urdu',serif;line-height:2;text-align:right}",
		body,
	};
}

/* ---------- the service ---------- */

const Reply = z.object({ pieces: z.array(z.object({ key: z.string().min(1).max(40), text: z.string().max(6000) })).max(80) });
type Reply = z.infer<typeof Reply>;

const FILE_RE = /^(Google Business Profile kit|WhatsApp Business kit|Property listing) - .+\.(txt|pdf)$/;
type Saved = KitWork & { files: KitFile[]; writtenFrom: string | null };

export function createKitService(deps: {
	repos: Pick<Repos, "orders" | "serviceWork">;
	workChanged: (orderId: string) => void;
	ai: () => KitAi;
	render: () => { pdf(i: PageInput): Promise<Rendered> };
	dirFor: (orderId: string) => string;
	openFile?: (path: string) => Promise<void>;
	now?: () => Date;
}) {
	const now = () => deps.now?.() ?? new Date();
	const busy = new Set<string>();

	const orderOf = (orderId: string): Order & { service: KitId } => {
		const o = deps.repos.orders.get(orderId);
		if (!o) throw new KitError("Order not found.");
		if (!(o.service in SPECS)) throw new KitError("This order is not a Google profile, WhatsApp Business or property order.");
		return o as Order & { service: KitId };
	};
	const openOrder = (orderId: string) => {
		const o = orderOf(orderId);
		if (o.status !== "open") throw new KitError(o.status === "cancelled" ? "This order is cancelled." : "This order is already delivered. Its kit cannot change.");
		return o;
	};
	const load = (o: Order & { service: KitId }): Saved => {
		const raw = (deps.repos.serviceWork.get(o.id)?.data ?? {}) as Partial<Saved>;
		const parsed = KitWork.safeParse(raw);
		const work = parsed.success ? parsed.data : KitWork.parse({});
		if (!raw.facts && o.service !== "property") work.facts = { name: o.customerName };
		return { ...work, files: Array.isArray(raw.files) ? raw.files : [], writtenFrom: typeof raw.writtenFrom === "string" ? raw.writtenFrom : null };
	};
	const store = (o: Order, saved: Saved, meta?: { model: string; madeAt: string }) => {
		const data = saved as unknown as Record<string, unknown>;
		if (deps.repos.serviceWork.get(o.id)) deps.repos.serviceWork.update(o.id, { data, ...meta });
		else deps.repos.serviceWork.create({ id: o.id, service: o.service, data, madeAt: meta?.madeAt ?? null, model: meta?.model ?? null });
	};
	const view = (orderId: string): KitView => {
		const o = orderOf(orderId);
		const row = deps.repos.serviceWork.get(o.id);
		const { files, writtenFrom, ...work } = load(o);
		let dir: string | null = null;
		try {
			dir = deps.dirFor(o.id);
		} catch {
			dir = null;
		}
		const spec = SPECS[o.service];
		return {
			orderId: o.id,
			kit: o.service,
			work,
			fixed: spec.fixed(work.facts),
			steps: spec.steps,
			...kitProblems(o.service, work, writtenFrom),
			files: dir ? files.filter((x) => existsSync(join(dir, x.name))) : [],
			model: row?.model ?? null,
			madeAt: row?.madeAt ?? null,
		};
	};

	return {
		get: view,

		/** Saves the facts and the owner's text. Piece keys, labels and limits stay as code made them. */
		save(orderId: string, work: KitWork): KitView {
			const o = openOrder(orderId);
			const w = KitWork.parse(work);
			const saved = load(o);
			const fields = new Map(KIT_INFO[o.service].fields.map((x) => [x.key, x.max]));
			const facts = Object.fromEntries(Object.entries(w.facts).flatMap(([k, v]) => (fields.has(k) ? [[k, v.replace(/\r/g, "").slice(0, fields.get(k))]] : [])));
			const texts = new Map(w.pieces.map((p) => [p.key, p.text.replace(/\r/g, "")]));
			store(o, { ...saved, facts, pieces: saved.pieces.map((p) => ({ ...p, text: texts.get(p.key) ?? p.text })) });
			deps.workChanged(o.id);
			return view(o.id);
		},

		/** The AI writes every piece from the facts. */
		async write(orderId: string, signal?: AbortSignal): Promise<KitView> {
			const o = openOrder(orderId);
			const saved = load(o);
			const spec = SPECS[o.service];
			const refused = refusalText(o.request);
			if (refused) throw new KitError(refused);
			const pre = spec.factBlockers(saved.facts);
			if (pre.length) throw new KitError(pre[0]!);
			if (busy.has(o.id)) throw new KitError("Rozi is already writing this kit.");
			busy.add(o.id);
			try {
				const ai = deps.ai();
				const model = ai.describeSlot("main").modelId;
				const facts = saved.facts;
				const plan = spec.plan(facts);
				const prompt = [
					"Facts (the only facts you may use):",
					...spec.prompt(facts).filter(Boolean),
					o.request.trim() ? `\nWhat the customer asked for:\n${o.request.trim()}` : "",
					"",
					`Write these ${plan.length} pieces. Reply with one entry for each key, in this order:`,
					...plan.map((p) => `- key "${p.key}" (${p.lang === "ur" ? "Urdu script" : "English"}, at most ${p.max} characters): ${p.ask}`),
				].join("\n");
				const check = (text: string): Check<Reply> => {
					let raw: unknown;
					try {
						raw = extractJson(text);
					} catch (err) {
						return { ok: false, problems: [(err as Error).message] };
					}
					const r = Reply.safeParse(raw);
					if (!r.success) return { ok: false, problems: describeIssues(r.error) };
					const problems: string[] = [];
					const got = new Map(r.data.pieces.map((p) => [p.key, p.text]));
					for (const p of plan) {
						const t = got.get(p.key);
						if (t === undefined || !t.trim()) {
							problems.push(`Write the piece "${p.key}".`);
							continue;
						}
						const { hard, soft } = pieceProblems(o.service, { ...p, text: t }, facts);
						problems.push(...[...hard, ...soft].map((x) => `"${p.key}": ${x}`));
					}
					for (const k of got.keys()) if (!plan.some((p) => p.key === k)) problems.push(`There is no piece "${k}". Use only the keys asked for.`);
					return problems.length ? { ok: false, problems } : { ok: true, value: r.data };
				};
				const r = await ai.generateChecked<Reply>(
					{
						system: `${spec.system}\n\n${TRUTH_RULES}\n\n${jsonInstructions(Reply)}`,
						prompt,
						check: (reply) => check(reply.text),
						repair: (problems) => `Your reply has problems:\n${problems.map((p) => `- ${p}`).join("\n")}\n\nReply again with the complete, corrected JSON only.`,
						failure: (tries, problems) => `The AI could not write a kit that keeps to the facts after ${tries} tries. First problem: ${problems[0] ?? "unknown"}`,
					},
					{ slot: "main", purpose: `kit.${o.service}`, customer: true, abortSignal: signal, maxOutputTokens: 8000 },
				);
				const got = new Map(r.value.pieces.map((p) => [p.key, p.text.trim()]));
				const cur = load(o);
				const pieces: KitPiece[] = plan.map((p) => ({ key: p.key, label: p.label, max: p.max, lang: p.lang, text: fillPlaceholders(got.get(p.key) ?? "", cur.facts) }));
				store(o, { ...cur, pieces, writtenFrom: JSON.stringify(aiFacts(o.service, facts)) }, { model, madeAt: now().toISOString() });
				deps.workChanged(o.id);
				return view(o.id);
			} finally {
				busy.delete(o.id);
			}
		},

		async make(orderId: string): Promise<KitView> {
			const o = openOrder(orderId);
			const { files: _, writtenFrom, ...w } = load(o);
			const { blockers } = kitProblems(o.service, w, writtenFrom);
			if (blockers.length) throw new KitError(`Fix these first: ${blockers.join(" ")}`);
			const dir = deps.dirFor(o.id);
			const title = SPECS[o.service].fileTitle(w.facts, o);
			const base = `${KIT_INFO[o.service].title} - ${safeName(title)}`;
			const at = now().toISOString();
			const txt = Buffer.from(`﻿${kitText(o.service, w, title)}`, "utf8");
			const pdf = await deps.render().pdf(kitPage(o.service, w, title));
			const made: KitFile[] = [
				{ name: `${base}.txt`, kind: "txt", bytes: txt.length, madeAt: at },
				{ name: `${base}.pdf`, kind: "pdf", bytes: pdf.bytes.length, madeAt: at },
			];
			writeFileSync(join(dir, made[0]!.name), txt);
			writeFileSync(join(dir, made[1]!.name), pdf.bytes);
			store(o, { ...w, files: made, writtenFrom });
			return view(o.id);
		},

		async open(orderId: string, name: string): Promise<void> {
			const o = orderOf(orderId);
			if (!FILE_RE.test(name) || !load(o).files.some((x) => x.name === name)) throw new KitError("Rozi did not make this file.");
			const path = join(deps.dirFor(o.id), name);
			if (!existsSync(path) || !statSync(path).isFile()) throw new KitError("The file is gone. Make the files again.");
			await deps.openFile?.(path);
		},
	};
}

export type KitService = ReturnType<typeof createKitService>;
