import { z } from "zod";
import { defineChannel, NoInput } from "./channels";
import { SERVICES } from "./orders";

/**
 * Sales Kit (TASK-074, PLAN section 10a): for each service, an OLX ad, a WhatsApp Status text, a price
 * list and sample work. The owner posts each one by hand. Rozi does not post to OLX or WhatsApp.
 *
 * - Prices come only from the owner (their own research). The price list is built by code from them,
 *   and the AI text may hold no other rupee amount.
 * - Sample work uses made-up details. Code adds the sample mark; the AI cannot leave it out.
 */

/** Services that get a kit. "Other" has no kit. The kill rule (TASK-076) will hide stopped services. */
export const KIT_SERVICES = SERVICES.filter((s) => s.id !== "other");

/** Code puts this on top and at the end of every sample. Do not change it without a reason. */
export const SAMPLE_MARK = "SAMPLE / نمونہ: made-up details, not a real customer.";

const Pkr = z.number().int().min(1).max(10_000_000);
export const PriceLine = z.object({
	item: z.string().trim().min(2, "Name each price line.").max(80),
	pricePkr: Pkr,
});
export type PriceLine = z.infer<typeof PriceLine>;
export const KitPrices = z.array(PriceLine).min(1, "Add at least one price.").max(10);

/** What the AI writes. Lengths fit OLX (title up to 70 letters) and a WhatsApp Status. */
export const KitText = z.object({
	olxTitle: z.string().trim().min(10).max(70),
	olxBody: z.string().trim().min(80).max(4000),
	statusText: z.string().trim().min(20).max(700),
	sampleTitle: z.string().trim().min(3).max(80),
	sampleText: z.string().trim().min(80).max(6000),
});
export type KitText = z.infer<typeof KitText>;

export const SalesKitView = z.object({
	service: z.string(),
	label: z.string(),
	/** The estimate from PLAN. A guide only; the owner sets the real prices. */
	hint: z.string(),
	prices: z.array(PriceLine),
	/** Built by code from `prices`. null: no prices yet. */
	priceList: z.string().nullable(),
	kit: z
		.object({
			olxTitle: z.string(),
			olxBody: z.string(),
			statusText: z.string(),
			sample: z.object({ title: z.string(), text: z.string() }),
			madeAt: z.string(),
			model: z.string(),
		})
		.nullable(),
	/** The prices changed after the kit was made. Make it again. */
	stale: z.boolean(),
});
export type SalesKitView = z.infer<typeof SalesKitView>;

const Service = z.enum(KIT_SERVICES.map((s) => s.id) as [string, ...string[]]);

export const salesKitChannels = {
	list: defineChannel("salesKit:list", NoInput, z.array(SalesKitView)),
	setPrices: defineChannel("salesKit:prices:set", z.object({ service: Service, prices: KitPrices }), SalesKitView),
	/** The AI writes the ad, Status text and sample. Needs prices first. */
	make: defineChannel("salesKit:make", z.object({ service: Service }), SalesKitView),
};
