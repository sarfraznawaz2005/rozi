import { z } from "zod";
import { defineChannel } from "./channels";

/**
 * Menus and price lists (TASK-080, PLAN "Ranked ways": Rozi does the layout in Urdu and English, the owner
 * gets the prices). The owner types the shop's sections and items as text, one per line. Code builds the
 * page from a template; no AI, so no price is ever made up. Output: an A4 PDF for print and a PNG of
 * page 1 for WhatsApp.
 */

export const MenuLang = z.enum(["en", "ur", "both"]);
export type MenuLang = z.infer<typeof MenuLang>;
export const MenuStyle = z.enum(["classic", "bold", "plain"]);
export type MenuStyle = z.infer<typeof MenuStyle>;

const T = (max: number) => z.string().trim().max(max);
export const MENU_MAX_PRICES = 3;

export const MenuItem = z.object({
	name: T(80).default(""),
	nameUr: T(80).default(""),
	/** Rupees. One per price column (for example Half and Full). null shows a dash. */
	prices: z.array(z.number().min(0).max(10_000_000).nullable()).max(MENU_MAX_PRICES).default([]),
	note: T(120).default(""),
});
export type MenuItem = z.infer<typeof MenuItem>;

export const MenuSection = z.object({
	title: T(60).default(""),
	titleUr: T(60).default(""),
	/** Price column names, for example ["Half", "Full"]. Empty for one price. */
	columns: z.array(T(20)).max(MENU_MAX_PRICES).default([]),
	items: z.array(MenuItem).max(200).default([]),
});
export type MenuSection = z.infer<typeof MenuSection>;

export const MenuWork = z.object({
	lang: MenuLang.default("both"),
	style: MenuStyle.default("classic"),
	/** "Menu" for food, "Price list" for a shop or a service. */
	kind: z.enum(["menu", "prices"]).default("menu"),
	shopName: T(80).default(""),
	shopNameUr: T(80).default(""),
	phone: T(40).default(""),
	address: T(160).default(""),
	/** One short line at the end, for example "Home delivery 12 pm - 11 pm". */
	footer: T(160).default(""),
	sections: z.array(MenuSection).max(40).default([]),
});
export type MenuWork = z.infer<typeof MenuWork>;
export type MenuWorkInput = z.input<typeof MenuWork>;

export const MenuFile = z.object({ name: z.string(), kind: z.enum(["pdf", "png"]), bytes: z.number().int(), madeAt: z.string(), pages: z.number().int().optional() });
export type MenuFile = z.infer<typeof MenuFile>;

export const MenuView = z.object({
	orderId: z.string(),
	work: MenuWork,
	/** Things to fix before the files can be made. */
	blockers: z.array(z.string()),
	/** Things to look at. They do not stop the files. */
	checks: z.array(z.string()),
	files: z.array(MenuFile),
});
export type MenuView = z.infer<typeof MenuView>;

const OrderId = z.object({ orderId: z.string().min(1) });

export const menuChannels = {
	get: defineChannel("menus:get", OrderId, MenuView),
	save: defineChannel("menus:save", OrderId.extend({ work: MenuWork }), MenuView),
	/** Page 1 as a PNG, from the saved work. */
	preview: defineChannel("menus:preview", OrderId, z.object({ png: z.string(), width: z.number(), height: z.number() })),
	/** Makes "Menu - Shop.pdf" and "Menu - Shop.png" in the order's folder. */
	make: defineChannel("menus:make", OrderId, MenuView),
	open: defineChannel("menus:open", OrderId.extend({ name: z.string().min(1).max(200) }), z.object({ ok: z.literal(true) })),
};

/* ---------- the text the owner types ---------- */

/*
 * One line per item. Fields are cut by "|". A line that starts with "#" is a section.
 *   # Karahi | کڑاہی | Half / Full
 *   Chicken karahi | چکن کڑاہی | 950 / 1,800 | Fresh daily
 *   Tea | 80
 * In an item line: the field with only prices is the prices ("-" for none); a field in Urdu script is
 * the Urdu name; the first other field is the English name and the next one is the note.
 * In a section line: the Urdu field is the Urdu title, and a field with "/" or after the title is the
 * price column names.
 */

const URDU = /[؀-ۿ]/;
const LATIN = /[A-Za-z]/;
const toAscii = (s: string) => s.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));

/** "Rs 1,800" -> 1800. "-" -> null. Anything else -> undefined (not a price). */
function priceOf(raw: string): number | null | undefined {
	const s = toAscii(raw).replace(/^\s*(rs\.?|pkr|روپے)\s*/i, "").replace(/\s*(\/-|rs\.?|روپے)\s*$/i, "").trim();
	if (/^[-–—]$/.test(s)) return null;
	if (!/^\d{1,3}(,\d{3})+(\.\d+)?$|^\d+(\.\d+)?$/.test(s)) return undefined;
	return Number(s.replace(/,/g, ""));
}
function pricesOf(field: string): (number | null)[] | undefined {
	const parts = field.split("/").map((x) => x.trim());
	if (!parts.length || parts.length > MENU_MAX_PRICES) return undefined;
	const out = parts.map(priceOf);
	return out.every((p) => p !== undefined) ? (out as (number | null)[]) : undefined;
}
const isUrdu = (s: string) => URDU.test(s) && !LATIN.test(s);

export function parseMenuText(text: string): MenuSection[] {
	const sections: MenuSection[] = [];
	const section = () => {
		if (!sections.length) sections.push({ title: "", titleUr: "", columns: [], items: [] });
		return sections[sections.length - 1]!;
	};
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line) continue;
		const fields = line.replace(/^#+\s*/, "").split("|").map((f) => f.trim()).filter(Boolean);
		if (line.startsWith("#")) {
			const s: MenuSection = { title: "", titleUr: "", columns: [], items: [] };
			for (const f of fields) {
				if (isUrdu(f) && !s.titleUr && !f.includes("/")) s.titleUr = f.slice(0, 60);
				else if (!s.title && !f.includes("/")) s.title = f.slice(0, 60);
				else if (!s.columns.length) s.columns = f.split("/").map((c) => c.trim().slice(0, 20)).filter(Boolean).slice(0, MENU_MAX_PRICES);
			}
			sections.push(s);
			continue;
		}
		const item: MenuItem = { name: "", nameUr: "", prices: [], note: "" };
		let pricesSet = false;
		for (const f of fields) {
			const p = pricesSet ? undefined : pricesOf(f);
			if (p) {
				item.prices = p;
				pricesSet = true;
			} else if (isUrdu(f) && !item.nameUr) item.nameUr = f.slice(0, 80);
			else if (!item.name && !isUrdu(f)) item.name = f.slice(0, 80);
			else if (!item.note) item.note = f.slice(0, 120);
		}
		if (item.name || item.nameUr) section().items.push(item);
	}
	return sections.slice(0, 40).map((s) => ({ ...s, items: s.items.slice(0, 200) }));
}

const showPrice = (p: number | null) => (p === null ? "-" : p.toLocaleString("en-US", { maximumFractionDigits: 2 }));

/** The saved sections as text again, in the same form the owner types. */
export function menuText(sections: MenuSection[]): string {
	const out: string[] = [];
	for (const s of sections) {
		const head = [s.title, s.titleUr, s.columns.length ? s.columns.join(" / ") : ""].filter(Boolean);
		if (head.length) out.push(`# ${head.join(" | ")}`);
		for (const i of s.items) out.push([i.name, i.nameUr, i.prices.length ? i.prices.map(showPrice).join(" / ") : "", i.note].filter(Boolean).join(" | "));
		out.push("");
	}
	return out.join("\n").trim();
}
