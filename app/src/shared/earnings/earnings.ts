import { z } from "zod";

/**
 * Earnings records (TASK-149, PLAN section 4 "Accountant"). Real money from platform data only:
 * - Gumroad: its sales API, read by plain code. No AI.
 * - Other platforms: the owner pastes the text of a platform page (for example Freelancer.com transactions). The
 *   Accountant (one model call, no tools) only points at lines. Code reads the amount, date and id from that exact line,
 *   and the owner confirms each row. No number ever comes from the model.
 * A sale is not money received: `kind` says what a row is, so totals never count a sale as a payout.
 */
export const EarningKind = z.enum(["sale", "payment", "payout", "fee", "refund"]);
export type EarningKind = z.infer<typeof EarningKind>;
export const PastePlatform = z.enum(["freelancer", "upwork", "fiverr", "payoneer", "bank", "other"]);
export type PastePlatform = z.infer<typeof PastePlatform>;

export const KIND_LABEL: Record<EarningKind, string> = {
	sale: "Sale (buyer paid the store)",
	payment: "Payment for work (credited to your account)",
	payout: "Payout (sent to your bank or wallet)",
	fee: "Fee (taken by the platform)",
	refund: "Refund (money given back)",
};

/** Currency marks Rozi reads. Anything else is not read: the row is refused, never guessed. */
const CURRENCY: Record<string, string> = { "US$": "USD", USD: "USD", USD$: "USD", $: "USD", PKR: "PKR", RS: "PKR", "RS.": "PKR", "₨": "PKR", EUR: "EUR", "€": "EUR", GBP: "GBP", "£": "GBP" };
const MONEY = /^(-|−)?\s*(US\$|USD\s?\$?|PKR|Rs\.?|₨|EUR|GBP|\$|€|£)\s?(-|−)?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$|^(-|−)?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\s?(USD|PKR|EUR|GBP)$/i;

/** "$1,234.50", "USD 12", "Rs. 5,000", "12.00 USD" -> minor units and a currency. null when it is not one clear amount. */
export function parseMoney(text: string): { minor: number; currency: string; negative: boolean } | null {
	const m = MONEY.exec(text.trim());
	if (!m) return null;
	const sym = m[2] ?? m[9]!;
	const whole = (m[4] ?? m[7]!).replace(/,/g, "");
	const frac = m[5] ?? m[8] ?? "";
	const currency = CURRENCY[sym.replace(/\s/g, "").toUpperCase()];
	if (!currency) return null;
	const minor = Number(whole) * 100 + Number(frac.padEnd(2, "0") || "0");
	if (!Number.isSafeInteger(minor)) return null;
	return { minor, currency, negative: !!(m[1] || m[3] || m[6]) };
}

/** Gumroad gives only a currency symbol. Only "$" is read as USD; other symbols are not guessed. */
export function gumroadCurrency(symbol: string | null): string | null {
	return symbol === "$" ? "USD" : symbol === "€" ? "EUR" : symbol === "£" ? "GBP" : null;
}

/** A date the platform printed, as YYYY-MM-DD, or null. */
export function parseDay(text: string | null): string | null {
	if (!text) return null;
	const t = text.trim();
	const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
	if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
	const ms = Date.parse(t);
	if (Number.isNaN(ms)) return null;
	const d = new Date(ms);
	if (d.getFullYear() < 2000 || d.getFullYear() > 2100) return null;
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export const AccountantOut = z.object({
	rows: z
		.array(
			z.object({
				line: z.number().int().min(1).describe("The line number, as Rozi numbered the paste."),
				kind: EarningKind,
				amountText: z.string().trim().min(1).max(40).describe("The amount exactly as it is written on that line, with its currency mark."),
				dateText: z.string().trim().max(40).nullable().describe("The date exactly as written on that line, or null."),
				refText: z.string().trim().max(60).nullable().describe("The transaction or invoice id exactly as written on that line, or null."),
			}),
		)
		.max(60),
});
export type AccountantOut = z.infer<typeof AccountantOut>;

export interface PastedRow {
	line: number;
	lineText: string;
	kind: EarningKind;
	minor: number;
	currency: string;
	day: string | null;
	ref: string | null;
}

/**
 * Code checks every row against the paste: the line exists, the amount, date and id are written on that exact line,
 * the amount is one clear amount with a currency mark, and no line is used twice. Any problem: nothing is kept.
 */
export function checkRows(lines: string[], out: AccountantOut): { ok: true; rows: PastedRow[] } | { ok: false; problems: string[] } {
	const problems: string[] = [];
	const rows: PastedRow[] = [];
	const used = new Set<number>();
	for (const r of out.rows) {
		const text = lines[r.line - 1];
		const at = `Line ${r.line}`;
		if (text === undefined) {
			problems.push(`${at} does not exist (the paste has ${lines.length} lines).`);
			continue;
		}
		if (used.has(r.line)) problems.push(`${at} is used twice. One row per line.`);
		used.add(r.line);
		if (!text.includes(r.amountText)) problems.push(`${at}: "${r.amountText}" is not written on that line. Copy the amount exactly as it is written.`);
		const money = parseMoney(r.amountText);
		if (!money) problems.push(`${at}: "${r.amountText}" is not one clear amount with a currency mark ($, USD, PKR, Rs, EUR, GBP).`);
		if (r.dateText && !text.includes(r.dateText)) problems.push(`${at}: the date "${r.dateText}" is not written on that line.`);
		if (r.refText && !text.includes(r.refText)) problems.push(`${at}: the id "${r.refText}" is not written on that line.`);
		if (money && money.minor === 0) problems.push(`${at}: the amount is zero. Leave out lines with no money.`);
		if (money) rows.push({ line: r.line, lineText: text, kind: r.kind, minor: money.minor, currency: money.currency, day: parseDay(r.dateText), ref: r.refText || null });
	}
	return problems.length ? { ok: false, problems } : { ok: true, rows };
}

/** A web address that may be stored as a source: https, and no key or token in it. */
export function sourceUrlProblem(url: string): string | null {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return "Give the page's full web address (https://...).";
	}
	if (u.protocol !== "https:") return "The page address must start with https://.";
	if (u.username || u.password) return "The page address must not hold a user name or password.";
	if ([...u.searchParams.keys()].some((k) => /token|key|secret|session|auth|sig|password|code/i.test(k))) return "The page address holds a key or token. Copy the address without it.";
	return null;
}
