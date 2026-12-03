import { z } from "zod";
import { defineChannel } from "./channels";

/**
 * Simple shop website (TASK-089, test-only). Off until the quick earning gate passes (see gates.ts).
 * The owner types the shop's facts. Code builds one page from a template: no AI, so no fact is made up.
 * Output: "Website - Shop.html" (one file, styles inside, no scripts, no web fonts, loads nothing) and a
 * phone-size PNG preview made in Rozi's locked page. Rozi never opens the HTML file in a browser and never
 * puts the site online: the owner or the shop does that.
 */

export const SiteLang = z.enum(["en", "ur", "both"]);
export type SiteLang = z.infer<typeof SiteLang>;
export const SiteColor = z.enum(["teal", "blue", "maroon", "green"]);
export type SiteColor = z.infer<typeof SiteColor>;

const T = (max: number) => z.string().trim().max(max);

export const SiteItem = z.object({
	name: T(80).default(""),
	nameUr: T(80).default(""),
	/** Rupees. null: no price shown. */
	price: z.number().int().min(0).max(10_000_000).nullable().default(null),
});
export type SiteItem = z.infer<typeof SiteItem>;

export const WebsiteWork = z.object({
	lang: SiteLang.default("both"),
	color: SiteColor.default("teal"),
	shopName: T(80).default(""),
	shopNameUr: T(80).default(""),
	tagline: T(140).default(""),
	taglineUr: T(140).default(""),
	about: T(800).default(""),
	aboutUr: T(800).default(""),
	/** One line per item: "English | Urdu | price". */
	items: z.array(SiteItem).max(40).default([]),
	hours: T(160).default(""),
	address: T(200).default(""),
	phone: T(40).default(""),
	whatsapp: T(40).default(""),
	/** A Google Maps share link, or empty. */
	mapLink: T(300).default(""),
});
export type WebsiteWork = z.infer<typeof WebsiteWork>;

export const SiteFile = z.object({ name: z.string(), kind: z.enum(["html", "png"]), bytes: z.number().int(), madeAt: z.string() });
export type SiteFile = z.infer<typeof SiteFile>;

export const WebsiteView = z.object({
	orderId: z.string(),
	work: WebsiteWork,
	blockers: z.array(z.string()),
	checks: z.array(z.string()),
	files: z.array(SiteFile),
	/** The service is off (quick earning gate): why. The facts can be saved, but no site is made. */
	off: z.string().nullable(),
});
export type WebsiteView = z.infer<typeof WebsiteView>;

const OrderId = z.object({ orderId: z.string().min(1) });

export const websiteChannels = {
	get: defineChannel("website:get", OrderId, WebsiteView),
	save: defineChannel("website:save", OrderId.extend({ work: WebsiteWork }), WebsiteView),
	/** Makes "Website - Shop.html" and "Website - Shop (phone).png" in the order's folder. */
	make: defineChannel("website:make", OrderId, WebsiteView),
	/** The PNG opens in the Windows photo viewer. The HTML file is only shown in its folder (PLAN section 8). */
	open: defineChannel("website:open", OrderId.extend({ name: z.string().min(1).max(200) }), z.object({ ok: z.literal(true) })),
};

const toAscii = (s: string) => s.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
const URDU = /[؀-ۿ]/;
const LATIN = /[A-Za-z]/;

/** "Rs 1,500" -> 1500. Anything else -> undefined. */
function priceOf(raw: string): number | undefined {
	const s = toAscii(raw).replace(/^\s*(rs\.?|pkr|روپے)\s*/i, "").replace(/\s*(\/-|rs\.?|روپے)\s*$/i, "").trim();
	if (!/^\d{1,3}(,\d{3})+$|^\d+$/.test(s)) return undefined;
	return Number(s.replace(/,/g, ""));
}

/** One item per line: "Haircut | بال کٹوائی | 300". Order of fields does not matter. */
export function parseSiteItems(text: string): SiteItem[] {
	const out: SiteItem[] = [];
	for (const raw of text.split(/\r?\n/)) {
		const fields = raw.split("|").map((f) => f.trim()).filter(Boolean);
		if (!fields.length) continue;
		const item: SiteItem = { name: "", nameUr: "", price: null };
		for (const f of fields) {
			const p = item.price === null ? priceOf(f) : undefined;
			if (p !== undefined) item.price = p;
			else if (URDU.test(f) && !LATIN.test(f) && !item.nameUr) item.nameUr = f.slice(0, 80);
			else if (!item.name) item.name = f.slice(0, 80);
		}
		if (item.name || item.nameUr) out.push(item);
	}
	return out.slice(0, 40);
}

export function siteItemsText(items: SiteItem[]): string {
	return items.map((i) => [i.name, i.nameUr, i.price === null ? "" : i.price.toLocaleString("en-US")].filter(Boolean).join(" | ")).join("\n");
}
