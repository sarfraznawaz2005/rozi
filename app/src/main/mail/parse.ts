import type { gmail_v1 } from "@googleapis/gmail";
import { htmlToText } from "@shared/mail/text";
import { isAutoReply } from "./limits";

/**
 * Plain code for the mail reader (TASK-153, PLAN section 7a). No AI and no network: it reads one Gmail message
 * (format "full") and decides if Rozi may use it. Mail is data: nothing here follows what the mail says.
 */

export const TEXT_MAX = 100_000;
export const HTML_MAX = 300_000;

/** Header names in lower case, each with its values in the order Gmail gives them (top of the message first). */
export function headerMap(headers: gmail_v1.Schema$MessagePartHeader[] | undefined): Map<string, string[]> {
	const m = new Map<string, string[]>();
	for (const h of headers ?? []) {
		const name = (h.name ?? "").trim().toLowerCase();
		if (!name) continue;
		const list = m.get(name) ?? [];
		list.push(h.value ?? "");
		m.set(name, list);
	}
	return m;
}

export interface AuthResult {
	/** The server that wrote the top-most Authentication-Results header, or null when there is none. */
	server: string | null;
	spf: string | null;
	dkim: string | null;
	dmarc: string | null;
}

/**
 * Reads only the top-most Authentication-Results header: the one Google's receiving server added last. Lower ones
 * were in the message when it arrived, so a sender can forge them. DKIM may have several results: any pass counts.
 */
export function authResults(h: Map<string, string[]>): AuthResult {
	const top = h.get("authentication-results")?.[0];
	if (!top) return { server: null, spf: null, dkim: null, dmarc: null };
	const clean = top.replace(/\([^)]*\)/g, " ");
	const server = (clean.split(";")[0] ?? "").trim().split(/\s+/)[0]?.toLowerCase() || null;
	const all = (method: string) => [...clean.matchAll(new RegExp(`(?:^|[;\\s])${method}\\s*=\\s*([a-z]+)`, "gi"))].map((x) => x[1]!.toLowerCase());
	const dkims = all("dkim");
	return { server, spf: all("spf")[0] ?? null, dkim: dkims.includes("pass") ? "pass" : (dkims[0] ?? null), dmarc: all("dmarc")[0] ?? null };
}

export const GOOGLE_SERVER = "mx.google.com";

export type FilterReason = "no-google-check" | "dmarc-fail" | "sender-not-proven" | "auto-reply";
export const FILTER_TEXT: Record<FilterReason, string> = {
	"no-google-check": "Google's sender check is missing, so Rozi cannot tell who sent it.",
	"dmarc-fail": "The sender's domain says this mail is not from them (DMARC failed).",
	"sender-not-proven": "Google could not prove the sender (SPF and DKIM did not pass).",
	"auto-reply": "An automatic or list mail. Rozi never replies to it.",
};

/**
 * The sender rules, in order. The first that matches decides.
 * 1. No Authentication-Results from mx.google.com at the top: filtered (fail closed).
 * 2. DMARC fail: filtered.
 * 3. DMARC pass: the sender is proven. This also covers forwarded mail (SPF fails at the forwarder, DKIM still passes).
 * 4. Otherwise SPF pass or DKIM pass proves the sender; neither: filtered.
 * Then: 5. an automatic or list mail is filtered (no reply to auto-replies).
 */
export function verdict(a: AuthResult, autoReply: boolean): FilterReason | null {
	if (a.server !== GOOGLE_SERVER) return "no-google-check";
	if (a.dmarc === "fail") return "dmarc-fail";
	if (a.dmarc !== "pass" && a.spf !== "pass" && a.dkim !== "pass") return "sender-not-proven";
	if (autoReply) return "auto-reply";
	return null;
}

/** "Name <a@b.c>" or "a@b.c". The address is in lower case. */
export function parseAddress(raw: string): { name: string | null; address: string } {
	const angle = /<\s*([^<>\s]+@[^<>\s]+)\s*>/.exec(raw);
	if (angle) {
		const name = raw
			.slice(0, angle.index)
			.trim()
			.replace(/^"(.*)"$/, "$1")
			.trim();
		return { name: name || null, address: angle[1]!.toLowerCase() };
	}
	const bare = /[^\s<>"',;]+@[^\s<>"',;]+/.exec(raw);
	return { name: null, address: (bare?.[0] ?? raw.trim()).toLowerCase() };
}

function decode(data: string, contentType: string | undefined): string {
	const bytes = Buffer.from(data, "base64url");
	const charset = /charset\s*=\s*"?([\w.:-]+)"?/i.exec(contentType ?? "")?.[1]?.toLowerCase() ?? "utf-8";
	try {
		return new TextDecoder(charset).decode(bytes);
	} catch {
		return new TextDecoder("utf-8").decode(bytes);
	}
}

/** The first text/plain and text/html parts that are not attachments. Attachments are never downloaded. */
export function bodies(payload: gmail_v1.Schema$MessagePart | undefined): { text: string | null; html: string | null } {
	let text: string | null = null;
	let html: string | null = null;
	const walk = (p: gmail_v1.Schema$MessagePart | undefined, depth: number) => {
		if (!p || depth > 20) return;
		const isFile = !!p.filename || !!p.body?.attachmentId;
		const mime = (p.mimeType ?? "").toLowerCase();
		if (!isFile && p.body?.data) {
			const ct = headerMap(p.headers).get("content-type")?.[0];
			if (mime === "text/plain" && text === null) text = decode(p.body.data, ct);
			else if (mime === "text/html" && html === null) html = decode(p.body.data, ct);
		}
		for (const c of p.parts ?? []) walk(c, depth + 1);
	};
	walk(payload, 0);
	return { text, html };
}

export interface ReadMail {
	id: string;
	threadId: string;
	messageId: string | null;
	fromAddr: string;
	fromName: string | null;
	replyTo: string | null;
	subject: string;
	receivedAt: string;
	text: string;
	html: string | null;
	status: "ok" | "filtered";
	filterReason: FilterReason | null;
	autoReply: boolean;
	spf: string | null;
	dkim: string | null;
	dmarc: string | null;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);
const oneLine = (s: string, n: number) => clip(s.replace(/[\r\n\t]+/g, " ").trim(), n);

/** One Gmail message to one row. A filtered message keeps no body. */
export function readMessage(m: gmail_v1.Schema$Message): ReadMail {
	const h = headerMap(m.payload?.headers);
	const first = (n: string) => h.get(n)?.[0] ?? "";
	const from = parseAddress(first("from"));
	const rt = first("reply-to") ? parseAddress(first("reply-to")).address : null;
	// isAutoReply wants one value per header name.
	const flat: Record<string, string> = {};
	for (const [k, v] of h) flat[k] = v.join(" ");
	const autoReply = isAutoReply(flat, from.address);
	const auth = authResults(h);
	const reason = verdict(auth, autoReply);
	const b = reason ? { text: "", html: null } : bodies(m.payload);
	const html = b.html === null ? null : clip(b.html, HTML_MAX);
	const text = reason ? "" : clip(b.text?.trim() ? b.text : html ? htmlToText(html) : (m.snippet ?? ""), TEXT_MAX);
	const ms = Number(m.internalDate);
	return {
		id: String(m.id),
		threadId: String(m.threadId ?? m.id),
		messageId: oneLine(first("message-id"), 500) || null,
		fromAddr: oneLine(from.address, 320),
		fromName: from.name ? oneLine(from.name, 200) : null,
		replyTo: rt && rt !== from.address ? oneLine(rt, 320) : null,
		subject: oneLine(first("subject"), 500),
		receivedAt: Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : new Date(0).toISOString(),
		text,
		html: reason ? null : html,
		status: reason ? "filtered" : "ok",
		filterReason: reason,
		autoReply,
		spf: auth.spf,
		dkim: auth.dkim,
		dmarc: auth.dmarc,
	};
}
