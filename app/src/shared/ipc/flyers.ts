import { z } from "zod";
import { defineChannel } from "./channels";
import { PostIcon } from "./social";

/**
 * Text-and-template flyers (TASK-082, PLAN ranked way 4 and "Posts and flyers"). The owner types the
 * shop's words: a headline, an offer, up to 6 short points, and the contact line. Code lays them out on
 * a template with one Lucide icon. No AI and no AI images, so no word or price is made up. The layout
 * follows the canvas-design skill: one big colour block, huge type, few words, strong order.
 * Output: an RGB PDF for print and a PNG for WhatsApp.
 */

export const FlyerLang = z.enum(["en", "ur", "both"]);
export type FlyerLang = z.infer<typeof FlyerLang>;
export const FlyerLook = z.enum(["sunrise", "ocean", "mono"]);
export type FlyerLook = z.infer<typeof FlyerLook>;
export const FlyerSize = z.enum(["a4", "a5", "square"]);
export type FlyerSize = z.infer<typeof FlyerSize>;

/** Page size in CSS pixels (96 per inch). A5 is 148 x 210 mm. */
export const FLYER_SIZES: Record<FlyerSize, { width: number; height: number; label: string; pngScale: 1 | 2 }> = {
	a4: { width: 794, height: 1123, label: "A4 (print)", pngScale: 2 },
	a5: { width: 559, height: 794, label: "A5 handbill (print)", pngScale: 2 },
	square: { width: 1080, height: 1080, label: "Square 1080 x 1080 (WhatsApp, Facebook)", pngScale: 1 },
};

export const FLYER_MAX_POINTS = 6;
const T = (max: number) => z.string().trim().max(max);

export const FlyerPoint = z.object({ en: T(90).default(""), ur: T(90).default("") });
export type FlyerPoint = z.infer<typeof FlyerPoint>;

export const FlyerWork = z.object({
	lang: FlyerLang.default("both"),
	look: FlyerLook.default("sunrise"),
	size: FlyerSize.default("a4"),
	icon: PostIcon.default("megaphone"),
	shopName: T(80).default(""),
	shopNameUr: T(80).default(""),
	headline: T(60).default(""),
	headlineUr: T(60).default(""),
	/** The big badge, for example "20% OFF" or "Rs 999". Empty for no badge. */
	offer: T(24).default(""),
	offerUr: T(24).default(""),
	points: z.array(FlyerPoint).max(FLYER_MAX_POINTS).default([]),
	/** For example "Till 30 November". */
	until: T(60).default(""),
	untilUr: T(60).default(""),
	phone: T(40).default(""),
	address: T(120).default(""),
});
export type FlyerWork = z.infer<typeof FlyerWork>;
export type FlyerWorkInput = z.input<typeof FlyerWork>;

export const FlyerFile = z.object({ name: z.string(), kind: z.enum(["pdf", "png"]), bytes: z.number().int(), madeAt: z.string(), width: z.number().int().optional(), height: z.number().int().optional() });
export type FlyerFile = z.infer<typeof FlyerFile>;

export const FlyerView = z.object({
	orderId: z.string(),
	work: FlyerWork,
	/** Things to fix before the files can be made. */
	blockers: z.array(z.string()),
	/** Things to look at. They do not stop the files. */
	checks: z.array(z.string()),
	files: z.array(FlyerFile),
});
export type FlyerView = z.infer<typeof FlyerView>;

const OrderId = z.object({ orderId: z.string().min(1) });

export const flyerChannels = {
	get: defineChannel("flyers:get", OrderId, FlyerView),
	save: defineChannel("flyers:save", OrderId.extend({ work: FlyerWork }), FlyerView),
	/** The flyer as a PNG, from the saved work. */
	preview: defineChannel("flyers:preview", OrderId, z.object({ png: z.string(), width: z.number(), height: z.number() })),
	/** Makes "Flyer - Shop.pdf" and "Flyer - Shop.png" in the order's folder. */
	make: defineChannel("flyers:make", OrderId, FlyerView),
	open: defineChannel("flyers:open", OrderId.extend({ name: z.string().min(1).max(200) }), z.object({ ok: z.literal(true) })),
};

/* ---------- the points the owner types: one per line, "English | Urdu" ---------- */

const URDU = /[؀-ۿ]/;
const LATIN = /[A-Za-z]/;
const isUrdu = (s: string) => URDU.test(s) && !LATIN.test(s);

/** "Free delivery | مفت ڈیلیوری" -> {en, ur}. A field in Urdu script is the Urdu text, in any order. */
export function parsePoints(text: string): FlyerPoint[] {
	const out: FlyerPoint[] = [];
	for (const raw of text.split(/\r?\n/)) {
		const fields = raw
			.replace(/^\s*[-*•]\s*/, "")
			.split("|")
			.map((f) => f.trim())
			.filter(Boolean);
		if (!fields.length) continue;
		const p: FlyerPoint = { en: "", ur: "" };
		for (const f of fields) {
			if (isUrdu(f) && !p.ur) p.ur = f.slice(0, 90);
			else if (!p.en && !isUrdu(f)) p.en = f.slice(0, 90);
		}
		out.push(p);
	}
	return out.slice(0, FLYER_MAX_POINTS);
}

export function pointsText(points: FlyerPoint[]): string {
	return points.map((p) => [p.en, p.ur].filter(Boolean).join(" | ")).join("\n");
}
