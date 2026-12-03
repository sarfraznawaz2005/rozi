import { z } from "zod";
import { defineChannel } from "./channels";

/**
 * Excel sheets for shops (TASK-079, PLAN "Ranked ways": stock, udhaar and invoice sheets; Rozi builds the
 * sheet, the owner trains the shop). Code builds the workbook from a template; no AI. Formulas do the
 * sums, so the shop only types what came in, went out, or was paid. Each workbook has a "How to use" sheet.
 */

export const SheetKind = z.enum(["stock", "udhaar", "invoice"]);
export type SheetKind = z.infer<typeof SheetKind>;
export const SheetLang = z.enum(["en", "ur"]);
export type SheetLang = z.infer<typeof SheetLang>;

const T = (max: number) => z.string().trim().max(max);
const Amount = z.number().min(0).max(1_000_000_000).nullable().default(null);

export const SheetItem = z.object({
	name: T(80).min(1, "Each item needs a name."),
	unit: T(20).default(""),
	/** Sale price in rupees. */
	price: Amount,
	/** Stock in hand on the first day. */
	opening: Amount,
	/** Reorder when stock in hand is this or less. */
	reorder: Amount,
});
export type SheetItem = z.infer<typeof SheetItem>;

export const SheetCustomer = z.object({
	name: T(80).min(1, "Each customer needs a name."),
	phone: T(30).default(""),
	/** Udhaar the customer already owes on the first day. */
	opening: Amount,
});
export type SheetCustomer = z.infer<typeof SheetCustomer>;

export const SheetWork = z.object({
	kind: SheetKind,
	lang: SheetLang,
	shopName: T(80).default(""),
	shopPhone: T(40).default(""),
	shopAddress: T(160).default(""),
	items: z.array(SheetItem).max(1_000).default([]),
	customers: z.array(SheetCustomer).max(1_000).default([]),
	/** Empty rows to type in (stock moves, udhaar entries). */
	rows: z.number().int().min(20).max(2_000).default(300),
	/** Adds a few practice rows for training. The shop deletes them after. */
	practice: z.boolean().default(true),
});
export type SheetWork = z.infer<typeof SheetWork>;
export type SheetWorkInput = z.input<typeof SheetWork>;

export const SheetFile = z.object({ name: z.string(), kind: SheetKind, bytes: z.number().int(), madeAt: z.string() });
export type SheetFile = z.infer<typeof SheetFile>;

export const SheetView = z.object({ orderId: z.string(), work: SheetWork, files: z.array(SheetFile) });
export type SheetView = z.infer<typeof SheetView>;

const OrderId = z.object({ orderId: z.string().min(1) });

export const sheetChannels = {
	get: defineChannel("sheets:get", OrderId, SheetView),
	save: defineChannel("sheets:save", OrderId.extend({ work: SheetWork }), SheetView),
	/** Make the Excel file in the order's folder. A new file of the same kind replaces the old one. */
	make: defineChannel("sheets:make", OrderId, SheetView),
	open: defineChannel("sheets:open", OrderId.extend({ name: z.string().min(1).max(200) }), z.object({ ok: z.literal(true) })),
};
