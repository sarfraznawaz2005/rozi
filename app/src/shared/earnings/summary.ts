import { z } from "zod";
import type { ServiceId } from "../ipc/orders";

/**
 * Earnings totals (TASK-162) and the income export (TASK-163) read the same ledger lines and the same rules, so the
 * export always matches the page. Plain code, no AI, integers only. Currencies are never converted or added together.
 *
 * Rules (each one has a test):
 * - Only recorded rows count. Proposed and rejected rows are not in the ledger.
 * - A sale or a payment is earned. Its fee (Gumroad's `fee_minor`) is taken off once, on the same line.
 * - A refunded or disputed sale is not earned.
 * - A fee row is taken off. A refund row is taken off.
 * - A payout is money sent to the owner's bank or wallet. It is shown, never added to income (the sale was counted).
 * - A pasted row with no way (a bank, wallet or Payoneer page) is listed but not counted: it may be the same money as an
 *   order payment or a platform payment. Payouts are the one exception: they are always listed as payouts.
 * - An order payment always comes from Rozi's own order records, so it is counted, also for the service "Other"
 *   (its own row, "Other orders").
 * - Days are Pakistan days (UTC+5, no daylight saving): a payment at 02:00 in Lahore on 1 July is in the new tax year.
 * - A payment on a cancelled order is listed but not counted: the owner may need to give it back.
 * - A line with no platform date uses the day Rozi recorded it, and says so.
 */
export const Counted = z.enum(["earned", "fee", "refund", "payout", "not-counted"]);
export type Counted = z.infer<typeof Counted>;

export const LedgerLine = z.object({
	/** "earning:<id>" or "order-payment:<id>". */
	id: z.string(),
	day: z.string(),
	dayFrom: z.enum(["platform", "recorded", "paid"]),
	wayId: z.string().nullable(),
	wayName: z.string().nullable(),
	platform: z.string(),
	kind: z.enum(["sale", "payment", "payout", "fee", "refund"]),
	counted: Counted,
	/** Why a line is not counted. */
	note: z.string().nullable(),
	amountMinor: z.number().int(),
	feeMinor: z.number().int(),
	currency: z.string(),
	/** A sale id, a transaction id, or a receipt number. Never a customer name. */
	ref: z.string(),
	sourceUrl: z.string().nullable(),
});
export type LedgerLine = z.infer<typeof LedgerLine>;

/** What a line adds to the net total, in minor units (0 when it is not counted). */
export function netOf(l: LedgerLine): number {
	if (l.counted === "earned") return l.amountMinor - l.feeMinor;
	if (l.counted === "fee" || l.counted === "refund") return -l.amountMinor;
	return 0;
}

export function countedOf(r: { kind: LedgerLine["kind"]; wayId: string | null; refunded?: boolean; chargedback?: boolean; cancelledOrder?: boolean; fromOrder?: boolean }): { counted: Counted; note: string | null } {
	if (r.kind === "payout") return { counted: "payout", note: null };
	if (r.cancelledOrder) return { counted: "not-counted", note: "The order was cancelled. You may need to give this money back." };
	if (!r.wayId && !r.fromOrder) return { counted: "not-counted", note: "Not tied to a way. It may be the same money as another record, so it is not added." };
	if ((r.kind === "sale" || r.kind === "payment") && (r.refunded || r.chargedback)) return { counted: "not-counted", note: r.chargedback ? "Disputed by the buyer." : "Refunded." };
	if (r.kind === "fee") return { counted: "fee", note: null };
	if (r.kind === "refund") return { counted: "refund", note: null };
	return { counted: "earned", note: null };
}

export const WayTotal = z.object({
	wayId: z.string(),
	wayName: z.string(),
	currency: z.string(),
	earnedMinor: z.number().int(),
	feesMinor: z.number().int(),
	refundsMinor: z.number().int(),
	netMinor: z.number().int(),
	payoutsMinor: z.number().int(),
	lines: z.number().int(),
});
export type WayTotal = z.infer<typeof WayTotal>;

export const CurrencyTotal = z.object({ currency: z.string(), netMinor: z.number().int(), payoutsMinor: z.number().int(), notCountedMinor: z.number().int(), notCountedLines: z.number().int() });
export type CurrencyTotal = z.infer<typeof CurrencyTotal>;

export const WayTokens = z.object({ wayId: z.string().nullable(), wayName: z.string(), tokens: z.number().int(), calls: z.number().int(), apiCostUsd: z.number(), subscriptionTokens: z.number().int() });
export type WayTokens = z.infer<typeof WayTokens>;

export const EarningsSummary = z.object({
	from: z.string().nullable(),
	to: z.string().nullable(),
	ways: z.array(WayTotal),
	currencies: z.array(CurrencyTotal),
	tokens: z.array(WayTokens),
	lines: z.number().int(),
});
export type EarningsSummary = z.infer<typeof EarningsSummary>;

/** The way id of counted lines that belong to no way (order payments for the service "Other"). */
export const NO_WAY = "none";
/** A Pakistan day (UTC+5 all year) for a stored time. Pakistan is the only country (PLAN section 1). */
export function pkDay(iso: string): string {
	const ms = Date.parse(iso);
	return Number.isNaN(ms) ? iso.slice(0, 10) : new Date(ms + 5 * 3_600_000).toISOString().slice(0, 10);
}

/** Totals per way and currency, and per currency, from ledger lines. Payouts with no way count in the currency total. */
export function summarize(lines: LedgerLine[], tokens: WayTokens[], period: { from: string | null; to: string | null }): EarningsSummary {
	const ways = new Map<string, WayTotal>();
	const cur = new Map<string, CurrencyTotal>();
	for (const l of lines) {
		const c = cur.get(l.currency) ?? { currency: l.currency, netMinor: 0, payoutsMinor: 0, notCountedMinor: 0, notCountedLines: 0 };
		cur.set(l.currency, c);
		if (l.counted === "payout") c.payoutsMinor += l.amountMinor;
		else if (l.counted === "not-counted") {
			c.notCountedMinor += l.amountMinor;
			c.notCountedLines++;
		} else c.netMinor += netOf(l);
		if (l.counted === "not-counted" || (!l.wayId && l.counted === "payout")) continue;
		const wayId = l.wayId ?? NO_WAY;
		const key = `${wayId}\u0000${l.currency}`;
		const w = ways.get(key) ?? { wayId, wayName: l.wayName ?? wayId, currency: l.currency, earnedMinor: 0, feesMinor: 0, refundsMinor: 0, netMinor: 0, payoutsMinor: 0, lines: 0 };
		ways.set(key, w);
		w.lines++;
		if (l.counted === "earned") {
			w.earnedMinor += l.amountMinor;
			w.feesMinor += l.feeMinor;
		} else if (l.counted === "fee") w.feesMinor += l.amountMinor;
		else if (l.counted === "refund") w.refundsMinor += l.amountMinor;
		else if (l.counted === "payout") w.payoutsMinor += l.amountMinor;
		w.netMinor += netOf(l);
	}
	return {
		from: period.from,
		to: period.to,
		ways: [...ways.values()].sort((a, b) => a.currency.localeCompare(b.currency) || b.netMinor - a.netMinor || a.wayName.localeCompare(b.wayName)),
		currencies: [...cur.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
		tokens: [...tokens].sort((a, b) => b.tokens - a.tokens),
		lines: lines.length,
	};
}

/** Order services (Local Services) and the way each one belongs to. "other" belongs to no way. */
export const SERVICE_WAY: Record<ServiceId, string | null> = {
	cv: "local-cv",
	translation: "local-translation",
	"social-posts": "shop-social-posts",
	flyer: "local-flyers",
	excel: "excel-sheets",
	menu: "menus",
	worksheet: "worksheets",
	"google-profile": "google-business-profile",
	"whatsapp-setup": "whatsapp-business",
	subtitles: "subtitles-urdu",
	property: "property-listings",
	"personal-statement": "personal-statement",
	website: "shop-website",
	other: null,
};

/** AI calls made by order tools (no agent run): the purpose names the way. Fixed in code, so it is not a guess. */
export const PURPOSE_WAY: Record<string, string> = {
	"cv.draft": "local-cv",
	"translation.draft": "local-translation",
	"translation.back": "local-translation",
	"social.write": "shop-social-posts",
	"worksheet.write": "worksheets",
	"subtitles.draft": "subtitles-urdu",
	"statement.edit": "personal-statement",
};

/** Pakistan's tax year runs from 1 July to 30 June. `year` 2026 is 1 July 2025 to 30 June 2026. */
export function taxYear(year: number): { from: string; to: string } {
	return { from: `${year - 1}-07-01`, to: `${year}-06-30` };
}

/** A CSV cell. Text that a spreadsheet could run as a formula gets a leading quote mark. */
export function csvCell(v: string | number | null): string {
	if (v === null) return "";
	let s = String(v);
	// A plain number like "-5.00" stays a number; any other text that starts like a formula is guarded.
	if (typeof v === "string" && /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
	return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const minorText = (n: number) => `${n < 0 ? "-" : ""}${Math.floor(Math.abs(n) / 100)}.${String(Math.abs(n) % 100).padStart(2, "0")}`;
export const EXPORT_HEADER = ["Date", "Date from", "Way", "Platform", "Kind", "Counted as", "Amount", "Fee", "Net", "Currency", "Reference", "Source", "Note"];

/** The income export: one row per ledger line. The Net column adds up to the page's net total per currency. */
export function exportCsv(lines: LedgerLine[]): string {
	const rows = [...lines]
		.sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id))
		.map((l) => [l.day, l.dayFrom, l.wayName ?? "", l.platform, l.kind, l.counted, minorText(l.amountMinor), minorText(l.counted === "earned" ? l.feeMinor : 0), minorText(netOf(l)), l.currency, l.ref, l.sourceUrl ?? "", l.note ?? ""]);
	return `${[EXPORT_HEADER, ...rows].map((r) => r.map((c) => csvCell(c)).join(",")).join("\r\n")}\r\n`;
}
