import { z } from "zod";
import { defineChannel } from "./channels";

/**
 * Text kits a shop or agent copies by hand (Epic 3B): Google Business Profile setup (TASK-084), WhatsApp
 * Business app setup (TASK-085) and property listings (TASK-087). The same pattern as the Sales Kit:
 * the owner types the facts, the AI writes the words, code checks the words against the facts, and the
 * owner copies each piece or makes a text file and a PDF.
 */

export const KIT_IDS = ["google-profile", "whatsapp-setup", "property"] as const;
export const KitId = z.enum(KIT_IDS);
export type KitId = z.infer<typeof KitId>;

export interface FactField {
	key: string;
	label: string;
	/** line: one line. text: a paragraph. lines: one entry per line. */
	kind: "line" | "text" | "lines";
	max: number;
	placeholder?: string;
	required?: boolean;
	/** false: never sent to the AI (phone, address). Code puts it in the kit. */
	toAi: boolean;
}

const f = (key: string, label: string, kind: FactField["kind"], max: number, placeholder: string, more: Partial<FactField> = {}): FactField => ({ key, label, kind, max, placeholder, toAi: true, ...more });

export const KIT_INFO: Record<KitId, { title: string; intro: string; fields: FactField[] }> = {
	"google-profile": {
		title: "Google Business Profile kit",
		intro: "Rozi writes the description, category ideas, service lines and a review request. The shop makes the profile with its own Google account, verifies it, and stays its owner.",
		fields: [
			f("name", "Shop name, exactly as on the signboard (one language)", "line", 100, "Ali Mobile Repair", { required: true }),
			f("kind", "What kind of shop", "line", 100, "Mobile phone repair shop", { required: true }),
			f("sells", "What the shop sells or does, in the shop's words", "text", 800, "Screen and battery change, charging port repair, software...", { required: true }),
			f("services", "Services or product groups (one per line, 10 at most)", "lines", 800, "Screen change\nBattery change"),
			f("area", "Area and city", "line", 100, "Gulberg, Lahore", { required: true }),
			f("extra", "Other true facts (year started, languages, parking, delivery)", "text", 600, "Open since 2015. Urdu and English. Same-day repair for most phones."),
			f("address", "Full address (Rozi does not send it to the AI)", "line", 200, "Shop 12, Main Market, Gulberg II, Lahore", { toAi: false, required: true }),
			f("hours", "Opening hours (one line per group of days)", "lines", 300, "Mon-Sat: 11am-9pm\nSun: closed", { toAi: false, required: true }),
			f("phone", "Shop phone (not sent to the AI)", "line", 40, "0300 1234567", { toAi: false }),
			f("website", "Website or Facebook page, if any (not sent to the AI)", "line", 200, "", { toAi: false }),
		],
	},
	"whatsapp-setup": {
		title: "WhatsApp Business kit",
		intro: "Rozi writes the profile text, greeting and away messages, quick replies, catalogue lines and FAQ for the free WhatsApp Business app. The shop installs it on its own phone. Not the WhatsApp API.",
		fields: [
			f("name", "Shop name", "line", 100, "Ali Mobile Repair", { required: true }),
			f("sells", "What the shop sells or does", "text", 800, "Mobile phone repair and accessories", { required: true }),
			f("area", "Area and city", "line", 100, "Gulberg, Lahore", { required: true }),
			f("hours", "Opening hours (one line per group of days)", "lines", 300, "Mon-Sat: 11am-9pm\nSun: closed", { required: true }),
			f("items", "Catalogue: one item per line: name | price | note (30 at most)", "lines", 3000, "Screen change (Samsung A series) | 4500 | 1 hour\nPhone cover | 500"),
			f("payment", "How customers pay (no account numbers)", "line", 200, "Cash, JazzCash, Easypaisa"),
			f("delivery", "Delivery or pickup", "line", 200, "Pickup from the shop. Delivery in Gulberg."),
			f("extra", "Other facts customers ask about", "text", 800, "Warranty 1 month on screens. Original and copy parts."),
			f("address", "Full address (not sent to the AI)", "line", 200, "Shop 12, Main Market, Gulberg II, Lahore", { toAi: false }),
			f("phone", "Shop WhatsApp number (not sent to the AI)", "line", 40, "0300 1234567", { toAi: false }),
		],
	},
	property: {
		title: "Property listing",
		intro: "Rozi writes the listing from the facts below only. Code writes the price, size and contact. The property owner checks every fact.",
		fields: [
			f("purpose", "For sale or for rent", "line", 20, "For sale", { required: true }),
			f("type", "Type (house, flat, plot, shop, office)", "line", 40, "House", { required: true }),
			f("area", "Society, block and city", "line", 120, "Block C, Wapda Town, Lahore", { required: true }),
			f("size", "Size (marla, kanal or sq ft)", "line", 40, "5 marla", { required: true }),
			f("price", "Price in rupees (whole number; monthly rent for rent)", "line", 20, "18500000", { required: true }),
			f("beds", "Bedrooms (blank for a plot or shop)", "line", 5, "3"),
			f("baths", "Bathrooms", "line", 5, "3"),
			f("features", "Features (one true fact per line)", "lines", 1000, "Double storey\nGas, electricity and water connected\nNear park"),
			f("papers", "Papers and possession", "line", 200, "Registry, transfer ready"),
			f("contact", "Contact name (not sent to the AI)", "line", 80, "Imran", { toAi: false, required: true }),
			f("phone", "Contact phone (not sent to the AI)", "line", 40, "0300 1234567", { toAi: false, required: true }),
		],
	},
};

/** One piece of AI text the owner copies. key and label come from code. */
export const KitPiece = z.object({
	key: z.string().min(1).max(40),
	label: z.string().max(120),
	text: z.string().max(6000).default(""),
	max: z.number().int().min(1).max(6000),
	lang: z.enum(["en", "ur"]).default("en"),
});
export type KitPiece = z.infer<typeof KitPiece>;

export const KitWork = z.object({
	facts: z.record(z.string(), z.string().max(4000)).default({}),
	pieces: z.array(KitPiece).max(80).default([]),
});
export type KitWork = z.infer<typeof KitWork>;

export const KitFile = z.object({ name: z.string(), kind: z.enum(["txt", "pdf"]), bytes: z.number().int(), madeAt: z.string() });
export type KitFile = z.infer<typeof KitFile>;

export const KitView = z.object({
	orderId: z.string(),
	kit: KitId,
	work: KitWork,
	/** Text code writes from the facts (name, address, hours, prices, contact). Not editable here. */
	fixed: z.array(z.object({ label: z.string(), text: z.string() })),
	/** How the shop or owner uses the kit, and the platform rules. */
	steps: z.array(z.string()),
	blockers: z.array(z.string()),
	checks: z.array(z.string()),
	files: z.array(KitFile),
	model: z.string().nullable(),
	madeAt: z.string().nullable(),
});
export type KitView = z.infer<typeof KitView>;

const OrderId = z.object({ orderId: z.string().min(1) });

export const kitChannels = {
	get: defineChannel("kits:get", OrderId, KitView),
	save: defineChannel("kits:save", z.object({ orderId: z.string().min(1), work: KitWork }), KitView),
	/** The AI writes every piece again from the facts. */
	write: defineChannel("kits:write", OrderId, KitView),
	/** A text file and a PDF in the order's folder. */
	make: defineChannel("kits:make", OrderId, KitView),
	open: defineChannel("kits:open", z.object({ orderId: z.string().min(1), name: z.string().min(1).max(200) }), z.object({ ok: z.literal(true) })),
};

export const isKit = (service: string): service is KitId => (KIT_IDS as readonly string[]).includes(service);
