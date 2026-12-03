import { z } from "zod";
import { defineChannel, NoInput } from "./channels";

/**
 * Local Services orders (TASK-066, PLAN "Local Services page").
 * The owner pastes or types a customer request. Rozi tracks the order, its price, what the customer
 * paid, and whether it was delivered. Payment is by Raast or wallet, recorded by hand.
 * Rozi never builds a payment QR and does not automate WhatsApp or OLX.
 */

/** Services from PLAN "Ranked ways" (1-4) and "More Local Services". Prices are estimates, shown as hints only. */
export const SERVICES = [
	{ id: "cv", label: "CV and cover letter", hint: "Rs 300-1,000" },
	{ id: "translation", label: "English-Urdu translation", hint: "Rs 800-5,000 a page" },
	{ id: "social-posts", label: "Shop social posts with Urdu captions", hint: "Rs 1,000-5,000 a pack" },
	{ id: "flyer", label: "Text-and-template flyer", hint: "Not priced yet" },
	{ id: "excel", label: "Excel stock, udhaar, or invoice sheet", hint: "Rs 1,000-3,000" },
	{ id: "menu", label: "Menu or price list", hint: "Rs 500-1,500" },
	{ id: "worksheet", label: "Worksheets or exam papers", hint: "Rs 500-2,000 a set" },
	{ id: "google-profile", label: "Google Business Profile setup", hint: "Rs 1,000-3,000" },
	{ id: "whatsapp-setup", label: "WhatsApp Business app setup", hint: "Rs 1,500-5,000" },
	{ id: "subtitles", label: "Subtitles and Urdu copy", hint: "Rs 500-3,000" },
	{ id: "property", label: "Property listing", hint: "Rs 300-1,000" },
	{ id: "personal-statement", label: "Personal statement editing", hint: "Rs 1,000-3,000" },
	{ id: "website", label: "Simple shop website", hint: "Rs 3,000-8,000" },
	{ id: "other", label: "Other", hint: "" },
] as const;

export const ServiceId = z.enum(SERVICES.map((s) => s.id) as [(typeof SERVICES)[number]["id"], ...(typeof SERVICES)[number]["id"][]]);
export type ServiceId = z.infer<typeof ServiceId>;
export const serviceLabel = (id: string): string => SERVICES.find((s) => s.id === id)?.label ?? id;

export const PayMethod = z.enum(["raast", "wallet"]);
export type PayMethod = z.infer<typeof PayMethod>;

/** Whole rupees. */
const Pkr = z.number().int().min(1).max(10_000_000);
const Name = z.string().trim().min(1, "Enter the customer's name.").max(100);
const Contact = z.string().trim().max(60).nullable();
const Request = z.string().max(20_000);

/**
 * Where an order is, for the owner:
 * new (nothing paid), part_paid, paid (in full, not delivered), delivered (some money still due),
 * done (delivered and paid in full), cancelled.
 */
export const OrderStage = z.enum(["new", "part_paid", "paid", "delivered", "done", "cancelled"]);
export type OrderStage = z.infer<typeof OrderStage>;

export const Payment = z.object({
	id: z.string(),
	amountPkr: z.number().int(),
	method: PayMethod,
	paidAt: z.string(),
});
export type Payment = z.infer<typeof Payment>;

export const OrderView = z.object({
	id: z.string(),
	customerName: z.string(),
	customerContact: z.string().nullable(),
	service: z.string(),
	request: z.string(),
	pricePkr: z.number().int(),
	paidPkr: z.number().int(),
	stage: OrderStage,
	deliveredAt: z.string().nullable(),
	cancelledAt: z.string().nullable(),
	createdAt: z.string(),
	payments: z.array(Payment),
	/** Customer files (TASK-071): how many are in the order's folder. */
	files: z.object({ count: z.number().int(), bytes: z.number().int() }),
	/** The owner keeps the files: never due for deletion. */
	keepFiles: z.boolean(),
	/** When the files are due for deletion (30 days after delivery or cancel). null: open order or kept. */
	filesDueAt: z.string().nullable(),
	filesDeletedAt: z.string().nullable(),
	/** Check before delivery (TASK-072). Delivery is refused until `complete`. */
	checklist: z.object({
		items: z.array(z.object({ id: z.string(), text: z.string(), tickedAt: z.string().nullable() })),
		complete: z.boolean(),
		left: z.number().int(),
	}),
});
export type OrderView = z.infer<typeof OrderView>;

/** active: not finished yet (includes delivered with money due). done: delivered and paid, or cancelled. */
export const OrderFilter = z.enum(["active", "done", "all"]);
export type OrderFilter = z.infer<typeof OrderFilter>;

export const NewOrder = z.object({
	customerName: Name,
	customerContact: Contact.default(null),
	service: ServiceId,
	request: Request.default(""),
	pricePkr: Pkr,
});
export type NewOrder = z.input<typeof NewOrder>;

export const OrderEdit = z.object({
	id: z.string().min(1),
	customerName: Name.optional(),
	customerContact: Contact.optional(),
	service: ServiceId.optional(),
	request: Request.optional(),
	pricePkr: Pkr.optional(),
});

const Id = z.object({ id: z.string().min(1) });

export const DueFiles = z.object({
	orderId: z.string(),
	customerName: z.string(),
	service: z.string(),
	closedAt: z.string(),
	dueAt: z.string(),
	count: z.number().int(),
	bytes: z.number().int(),
});
export type DueFiles = z.infer<typeof DueFiles>;

export const ordersChannels = {
	list: defineChannel("orders:list", z.object({ filter: OrderFilter.default("active") }).optional(), z.array(OrderView)),
	create: defineChannel("orders:create", NewOrder, OrderView),
	update: defineChannel("orders:update", OrderEdit, OrderView),
	pay: defineChannel("orders:pay", z.object({ id: z.string().min(1), amountPkr: Pkr, method: PayMethod }), OrderView),
	/** For a payment recorded by mistake. */
	removePayment: defineChannel("orders:payment:remove", z.object({ paymentId: z.string().min(1) }), OrderView),
	/** Tick or untick one check-before-delivery item. Open orders only. */
	check: defineChannel("orders:check", z.object({ id: z.string().min(1), item: z.string().min(1).max(40), ticked: z.boolean() }), OrderView),
	/** Refused until every check is ticked. */
	deliver: defineChannel("orders:deliver", Id, OrderView),
	cancel: defineChannel("orders:cancel", Id, OrderView),
	/** Keep (or stop keeping) one order's customer files. */
	keepFiles: defineChannel("orders:files:keep", z.object({ id: z.string().min(1), keep: z.boolean() }), OrderView),
	/** Orders whose customer files are due for deletion. Shown to the owner first. */
	filesDue: defineChannel("orders:files:due", NoInput, z.array(DueFiles)),
	/** The owner clicked Delete. Each order is checked again before its folder is removed. */
	deleteFiles: defineChannel(
		"orders:files:delete",
		z.object({ ids: z.array(z.string().min(1)).min(1).max(500) }),
		z.object({ deleted: z.array(z.object({ orderId: z.string(), count: z.number().int(), bytes: z.number().int() })), skipped: z.array(z.object({ orderId: z.string(), reason: z.string() })) }),
	),
	counts: defineChannel("orders:counts", NoInput, z.object({ active: z.number().int(), done: z.number().int(), duePkr: z.number().int() })),
};

/** Push event: an order changed. The page fetches again. */
export const ordersEvents = { changed: "orders:changed" } as const;
