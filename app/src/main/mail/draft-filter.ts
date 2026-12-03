import { SECRET_FORMATS } from "../builds/scan";
import { removePakistanIds, scrubCustomerText } from "../privacy/pii";
import { hasKnownSecret } from "../security/redact";

/**
 * The draft filter (TASK-155, PLAN section 7a step 5). Code, no AI. A reply draft is checked before the owner can
 * approve it. Any hit blocks the draft; the owner edits the text and the filter runs again. Hits name the kind and the
 * line, never the value. If a check itself fails, the draft is blocked (fail closed).
 * Kinds: email, phone, cnic, card (and IBAN), key, path, link (not on the allowed list), image, html.
 */
export type DraftHitKind = "email" | "phone" | "cnic" | "card" | "key" | "path" | "link" | "image" | "html" | "error";
export interface DraftHit {
	kind: DraftHitKind;
	where: string;
}

/** NFKC, no zero-width, bidi or soft-hyphen characters, and Urdu or Arabic digits as 0-9, so a hidden or other-script number cannot slip by. */
export const normalizeDraft = (s: string) =>
	s
		.normalize("NFKC")
		.replace(/[­᠎​-‏‪-‮⁠-⁤⁦-⁩﻿]/g, "")
		.replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0))
		.replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660));

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const URL_RE = /\b(?:https?|ftp|file):\/\/[^\s<>()"'`]+|\bwww\.[^\s<>()"'`]+/gi;
/** A bare domain on any TLD: "shop.example.xyz". Common file names (INSTALL.md, setup.exe) are not domains. */
const DOMAIN = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,24})\b/gi;
const FILE_EXT = new Set(["md", "txt", "exe", "msi", "js", "ts", "json", "pdf", "zip", "png", "jpg", "jpeg", "gif", "csv", "docx", "xlsx", "pptx", "apk", "dmg", "html", "htm", "log", "ini", "yml", "yaml", "xml"]);
const IP = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/;
const PATHS = [/\b[A-Za-z]:[\\/]/, /\\\\[^\s\\]+\\/, /(?:^|[\s"'(])~[\\/]/, /\$HOME\b|%USERPROFILE%|%APPDATA%/i, /\/(?:Users|home)\/[^\s/]+/];
const HTML_TAG = /<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?\/?>/i;
const MD_IMAGE = /!\[[^\]]*\]\([^)]*\)/;
const DATA_URI = /\bdata:[a-z]+\/[a-z0-9.+-]+[;,]/i;
/** 9 to 15 digits with optional separators and an optional + in front: phone numbers of any country. */
const PHONE_ANY = /(?<![\w+])\+?\d(?:[\s().-]{0,2}\d){8,14}(?!\w)/g;
const CARD = /(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g;

function luhn(digits: string): boolean {
	let sum = 0;
	for (let i = 0; i < digits.length; i++) {
		let n = Number(digits[digits.length - 1 - i]);
		if (i % 2) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
		sum += n;
	}
	return digits.length >= 13 && sum % 10 === 0;
}

/** True when the link is on the allowed list as the whole parsed URL: protocol, host, port, path, query and hash. */
function allowedLink(link: string, allowed: URL[]): boolean {
	let u: URL;
	try {
		u = new URL(/^www\./i.test(link) ? `https://${link}` : link);
	} catch {
		return false;
	}
	if (u.username || u.password) return false;
	return allowed.some((a) => a.href === u.href);
}

export async function checkDraft(draft: { subject: string; body: string }, opts: { allowedLinks?: string[]; allowedEmails?: string[] } = {}): Promise<{ ok: boolean; hits: DraftHit[] }> {
	const hits: DraftHit[] = [];
	const add = (kind: DraftHitKind, where: string) => {
		if (!hits.some((h) => h.kind === kind && h.where === where)) hits.push({ kind, where });
	};
	try {
		const allowed = (opts.allowedLinks ?? []).flatMap((x) => {
			try {
				return [new URL(x)];
			} catch {
				return [];
			}
		});
		const allowedHosts = new Set(allowed.map((a) => a.hostname.toLowerCase()));
		const okEmails = new Set((opts.allowedEmails ?? []).map((e) => e.trim().toLowerCase()));
		const lines = [{ where: "the subject", text: draft.subject }, ...draft.body.split(/\r?\n/).map((t, i) => ({ where: `body line ${i + 1}`, text: t }))];
		for (const { where, text: raw } of lines) {
			const text = normalizeDraft(raw);
			if (!text.trim()) continue;
			if (hasKnownSecret(text) || hasKnownSecret(raw)) add("key", where);
			for (const [re] of SECRET_FORMATS) if (re.test(text)) add("key", where);
			if (PATHS.some((re) => re.test(text))) add("path", where);
			if (HTML_TAG.test(text)) add("html", where);
			if (MD_IMAGE.test(text) || DATA_URI.test(text) || /<img\b/i.test(text)) add("image", where);
			// Links: full URLs, then bare domains and IP addresses that are not part of an email or an allowed URL.
			const links = text.match(URL_RE) ?? [];
			for (const l of links) if (!allowedLink(l.replace(/[.,;:!?]+$/, ""), allowed)) add("link", where);
			let rest = text.replace(URL_RE, " ");
			const emails = rest.match(EMAIL) ?? [];
			for (const e of emails) if (!okEmails.has(e.toLowerCase())) add("email", where);
			rest = rest.replace(EMAIL, " ");
			for (const m of rest.matchAll(DOMAIN)) if (!FILE_EXT.has(m[1]!.toLowerCase()) && !allowedHosts.has(m[0].toLowerCase())) add("link", where);
			if (IP.test(rest)) add("link", where);
			// Numbers: Pakistan CNIC and phones (Rozi's rules), cards (Luhn), other phones.
			const pk = removePakistanIds(rest);
			if (pk.cnic) add("cnic", where);
			if (pk.phone) add("phone", where);
			let left = pk.text;
			for (const m of left.matchAll(CARD)) if (luhn(m[0].replace(/\D/g, ""))) add("card", where);
			left = left.replace(CARD, (m) => (luhn(m.replace(/\D/g, "")) ? " " : m));
			if (PHONE_ANY.test(left)) add("phone", where);
			PHONE_ANY.lastIndex = 0;
			// The second layer: @openredaction/core (email, card, IBAN), on this PC.
			const r = await scrubCustomerText(rest);
			if (r.found.EMAIL) add("email", where);
			if (r.found.CREDIT_CARD || r.found.IBAN) add("card", where);
		}
	} catch {
		add("error", "the draft");
	}
	return { ok: hits.length === 0, hits };
}

export const HIT_TEXT: Record<DraftHitKind, string> = {
	email: "an email address",
	phone: "a phone number",
	cnic: "a CNIC number",
	card: "a card or bank account number",
	key: "a key, token or password",
	path: "a file path on this PC",
	link: "a link that is not on the allowed list",
	image: "an image",
	html: "HTML code",
	error: "something Rozi could not check (the check failed, so the draft is blocked)",
};
