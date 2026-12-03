import { z } from "zod";
import { defineChannel } from "./channels";

/**
 * Receipts (TASK-073, PLAN "Records: simple receipts"). One receipt per order, made again after each
 * payment: the price, every payment, what is paid and what is still due. English or Urdu. A PDF and a
 * PNG for WhatsApp, in the order's folder. Code only, no AI.
 */

export const ReceiptLang = z.enum(["en", "ur"]);
export type ReceiptLang = z.infer<typeof ReceiptLang>;

/** The owner's business, printed at the top. Saved once for all receipts. */
export const ReceiptBusiness = z.object({
	name: z.string().trim().max(80).default(""),
	phone: z.string().trim().max(40).default(""),
});
export type ReceiptBusiness = z.infer<typeof ReceiptBusiness>;

export const ReceiptFile = z.object({ name: z.string(), kind: z.enum(["pdf", "png"]), bytes: z.number().int() });
export type ReceiptFile = z.infer<typeof ReceiptFile>;

export const ReceiptView = z.object({
	orderId: z.string(),
	/** The same for every receipt of this order. */
	number: z.string(),
	business: ReceiptBusiness,
	lang: ReceiptLang,
	/** Why a receipt cannot be made now (no payment, cancelled). null: it can. */
	blocked: z.string().nullable(),
	files: z.array(ReceiptFile),
});
export type ReceiptView = z.infer<typeof ReceiptView>;

const OrderId = z.object({ orderId: z.string().min(1) });
const Make = OrderId.extend({ business: ReceiptBusiness, lang: ReceiptLang });

export const receiptChannels = {
	get: defineChannel("receipts:get", OrderId, ReceiptView),
	/** The receipt as a PNG, without saving a file. */
	preview: defineChannel("receipts:preview", Make, z.object({ png: z.string(), width: z.number(), height: z.number() })),
	/** Saves the business and language, and makes "Receipt - Customer.pdf" and ".png" in the order's folder. */
	make: defineChannel("receipts:make", Make, ReceiptView),
	open: defineChannel("receipts:open", OrderId.extend({ name: z.string().min(1).max(200) }), z.object({ ok: z.literal(true) })),
};
