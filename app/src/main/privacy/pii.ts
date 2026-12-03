/**
 * Customer privacy (PLAN section 10a, TASK-071): code removes personal numbers from customer text
 * before any AI sees it. Customer data stays on this PC.
 *
 * Two layers, in this order:
 * 1. Rozi's own rules for Pakistan: CNIC numbers and Pakistan phone numbers (mobile and landline).
 *    They run first, because @openredaction/core finds no CNIC and mislabels Pakistan phones
 *    (spike, DEPENDENCIES.md).
 * 2. @openredaction/core, limited to a short list of patterns (email, card, IBAN). Its full
 *    default set marks ordinary words ("Lahore", "My name is") as gamer tags, so it is not used.
 *    It runs fully on this PC; Rozi sets no webhook and no hosted API.
 *
 * Digits can be ASCII (0-9), Urdu (۰-۹) or Arabic (٠-٩).
 */

/** Matching runs on a copy with plain digits. Each Urdu or Arabic digit is one character, like 0-9, so positions match. */
const asciiDigits = (s: string): string =>
	s.replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0)).replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660));

/** One optional separator inside a number: dash, en dash, space, or dot. */
const SEP = String.raw`[-–.\s]?`;

export const CNIC_LABEL = "[CNIC]";
export const PHONE_LABEL = "[PHONE]";

/** 5 + 7 + 1 digits: 35202-1234567-1, 3520212345671, 35202 1234567 1. */
const CNIC = new RegExp(String.raw`(?<!\d)\d{5}${SEP}\d{7}${SEP}\d(?!\d)`, "g");

/**
 * Mobile: 03XX-XXXXXXX, 0300 123 4567, +92 300 1234567, 0092-300-1234567, 92 3001234567.
 * The network code is 3 then two digits.
 */
const MOBILE = new RegExp(String.raw`(?<!\d)(?:(?:\+|00)\s?92${SEP}|92${SEP}|0)3\d{2}${SEP}\d{3}${SEP}\d{4}(?!\d)`, "g");

/**
 * Landline: an area code of 2 to 4 digits (not starting with 3, that is mobile) and 5 to 8 digits.
 * 042-35761234, 021 34567890, 051-1234567, +92 42 35761234, (042) 3576 1234.
 * Without a 0 or +92 / 0092 in front, a number is not taken as a landline.
 */
const LANDLINE = new RegExp(String.raw`(?<!\d)(?:(?:\+|00)\s?92${SEP}\(?|\(?0)[1-24-9]\d{1,3}\)?${SEP}\d{3,4}${SEP}\d{2,4}(?!\d)`, "g");

/** A landline has 9 or 10 digits after the leading 0 (or after 92). Fewer is a short number, more is something else. */
function isLandline(match: string): boolean {
	const d = match.replace(/\D/g, "");
	const national = d.startsWith("0092") ? d.slice(4) : /^\s*\+/.test(match) ? d.slice(2) : d.replace(/^0/, "");
	return national.length >= 9 && national.length <= 10;
}

export interface PakistanIdHits {
	text: string;
	cnic: number;
	phone: number;
}

/** Replaces matches found in the plain-digit copy, in both the original and the copy. Returns how many. */
function swap(t: { orig: string; plain: string }, re: RegExp, label: string, ok: (m: string) => boolean = () => true): number {
	let n = 0;
	let orig = "";
	let plain = "";
	let at = 0;
	for (const m of t.plain.matchAll(re)) {
		if (!ok(m[0])) continue;
		orig += t.orig.slice(at, m.index) + label;
		plain += t.plain.slice(at, m.index) + label;
		at = m.index + m[0].length;
		n++;
	}
	t.orig = orig + t.orig.slice(at);
	t.plain = plain + t.plain.slice(at);
	return n;
}

/** Rozi's own rules: CNIC first (13 digits), then mobiles, then landlines. Synchronous. */
export function removePakistanIds(text: string): PakistanIdHits {
	const t = { orig: text, plain: asciiDigits(text) };
	const cnic = swap(t, CNIC, CNIC_LABEL);
	const mobile = swap(t, MOBILE, PHONE_LABEL);
	const landline = swap(t, LANDLINE, PHONE_LABEL, isLandline);
	return { text: t.orig, cnic, phone: mobile + landline };
}

/**
 * Where Rozi's own rules find CNIC and phone numbers, as start and end positions, in the same order
 * as removePakistanIds. The translation service (TASK-078) uses it to keep these numbers away from
 * the AI and put them back after.
 */
export function pakistanIdSpans(text: string): { start: number; end: number }[] {
	const plain = asciiDigits(text);
	const spans: { start: number; end: number }[] = [];
	const take = (re: RegExp, ok: (m: string) => boolean = () => true) => {
		for (const m of plain.matchAll(re)) {
			const start = m.index;
			const end = start + m[0].length;
			if (ok(m[0]) && !spans.some((s) => start < s.end && end > s.start)) spans.push({ start, end });
		}
	};
	take(CNIC);
	take(MOBILE);
	take(LANDLINE, isLandline);
	return spans.sort((a, b) => a.start - b.start);
}

/** The @openredaction/core patterns Rozi uses. Names, addresses and phones are off (see above). */
export const OPENREDACTION_PATTERNS = ["EMAIL", "CREDIT_CARD", "IBAN"] as const;

type Detector = { detect(text: string): Promise<{ redacted: string; detections: { type: string }[] }> };
let detector: Promise<Detector> | null = null;

function openRedaction(): Promise<Detector> {
	detector ??= import("@openredaction/core").then(
		({ OpenRedaction }) =>
			new OpenRedaction({
				patterns: [...OPENREDACTION_PATTERNS],
				includeNames: false,
				includeAddresses: false,
				includePhones: false,
				enableAuditLog: false,
				enableMetrics: false,
				enableCache: false,
			}) as unknown as Detector,
	);
	return detector;
}

export interface ScrubResult {
	text: string;
	/** How many of each kind were removed: cnic, phone, and the openredaction types (EMAIL, CREDIT_CARD, IBAN). */
	found: Record<string, number>;
}

/** Customer text, ready for an AI: CNIC, phones, emails, card numbers and IBANs replaced by labels. */
export async function scrubCustomerText(text: string): Promise<ScrubResult> {
	const own = removePakistanIds(text);
	const found: Record<string, number> = {};
	if (own.cnic) found.cnic = own.cnic;
	if (own.phone) found.phone = own.phone;
	if (!own.text.trim()) return { text: own.text, found };
	const r = await (await openRedaction()).detect(own.text);
	for (const d of r.detections) found[d.type] = (found[d.type] ?? 0) + 1;
	return { text: r.redacted, found };
}
