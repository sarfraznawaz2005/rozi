import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/**
 * Icons and link QR codes for flyers, posts and receipts (TASK-069). Both give SVG text for the
 * HTML templates of the render engine (render/), which runs no scripts.
 *
 * QR codes are for links only. Rozi NEVER makes a payment QR (PLAN: "Raast QR: never build a payment QR.
 * Use the QR from the owner's bank app."). `linkQr` takes only an http(s) link and refuses text that
 * looks like a payment code (EMVCo, Raast, IBAN, wallet or UPI links, account numbers).
 */

/* ---------- icons: lucide-static (ISC) ---------- */

const ICON_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
let iconDir: string | null = null;
const iconCache = new Map<string, string>();

function iconsFolder(): string {
	iconDir ??= join(dirname(createRequire(import.meta.url).resolve("lucide-static/package.json")), "icons");
	return iconDir;
}

/** Hex, a colour name, rgb()/rgba() or currentColor. Anything else is refused, so it cannot break out of the attribute. */
const COLOR = /^(#[0-9a-f]{3,8}|[a-z]{3,20}|rgba?\(\s*[\d.]+%?\s*(,\s*[\d.]+%?\s*){2,3}\))$/i;
function color(v: string): string {
	if (!COLOR.test(v)) throw new Error(`Not a colour: ${v.slice(0, 40)}`);
	return v;
}

/** A Lucide icon as SVG text, e.g. icon("phone", { size: 32, color: "#0a7" }). Throws for an unknown name. */
export function icon(name: string, opts: { size?: number; color?: string; strokeWidth?: number } = {}): string {
	if (!ICON_NAME.test(name) || name.length > 60) throw new Error(`Unknown icon: ${name}`);
	let svg = iconCache.get(name);
	if (!svg) {
		try {
			svg = readFileSync(join(iconsFolder(), `${name}.svg`), "utf8")
				.replace(/<!--[\s\S]*?-->/g, "")
				.replace(/\s+/g, " ")
				.replace(/> </g, "><")
				.trim();
		} catch {
			throw new Error(`Unknown icon: ${name}`);
		}
		iconCache.set(name, svg);
	}
	const size = String(Math.min(512, Math.max(8, Math.round(opts.size ?? 24))));
	const sw = String(Math.min(4, Math.max(0.5, opts.strokeWidth ?? 2)));
	return svg
		.replace(/ width="24"/, ` width="${size}"`)
		.replace(/ height="24"/, ` height="${size}"`)
		.replace(/ stroke="currentColor"/, ` stroke="${color(opts.color ?? "currentColor")}"`)
		.replace(/ stroke-width="2"/, ` stroke-width="${sw}"`)
		.replace(/<svg /, '<svg aria-hidden="true" ');
}

/* ---------- link QR codes: qrcode-generator (MIT) ---------- */

export class PaymentQrRefused extends Error {}

/** Signs of a payment code. Any match refuses the QR. */
const PAYMENT_SIGNS: { re: RegExp; why: string }[] = [
	{ re: /^0002\d{2}/, why: "an EMVCo payment code (the kind Raast and bank apps use)" },
	{ re: /raast/i, why: "a Raast payment" },
	{ re: /\bPK\d{2}[A-Z]{4}\d{16}\b/i, why: "an IBAN (bank account)" },
	{ re: /^(upi|bitcoin|ethereum|easypaisa|jazzcash|sadapay|nayapay|payto|paypal):/i, why: "a payment link" },
	{ re: /(^|[/.?&=_-])(pay|payment|payments|checkout|transfer|send-money|sendmoney|wallet)([/.?&=_-]|$)/i, why: "a payment page" },
];
/** Payment sites: a link to any of them is refused. */
const PAYMENT_HOSTS = /(^|\.)(paypal\.(com|me)|payoneer\.com|wise\.com|easypaisa\.com\.pk|jazzcash\.com\.pk|sadapay\.pk|nayapay\.com|raast\.\w+|1link\.net\.pk|stripe\.com)$/i;
const safeDecode = (s: string) => {
	try {
		return decodeURIComponent(s.replace(/\+/g, " "));
	} catch {
		return s;
	}
};
/** WhatsApp chat links hold a phone number, which is fine: they open a chat, not a payment. */
const CHAT_HOSTS = /^(wa\.me|api\.whatsapp\.com|chat\.whatsapp\.com)$/i;

const refuse = (why: string) => `Rozi does not make payment QR codes. This looks like ${why}. Use the QR code from the owner's bank app.`;

/** Why this text cannot become a QR code, or null when it is a plain link. */
export function qrRefusal(text: string): string | null {
	for (const s of PAYMENT_SIGNS) if (s.re.test(text)) return refuse(s.why);
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return "A QR code can only hold a web link (https://...).";
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return "A QR code can only hold a web link (https://...).";
	if (url.username || url.password) return "The link cannot hold a user name or password.";
	if (PAYMENT_HOSTS.test(url.hostname)) return refuse("a payment site");
	// An account, Raast ID (a phone number) or card number in a link. WhatsApp chat links may hold a phone number.
	if (!CHAT_HOSTS.test(url.hostname) && /\d{11,}/.test(url.pathname + url.search + url.hash)) return refuse("a long number (an account, Raast ID or card number)");
	if (CHAT_HOSTS.test(url.hostname) && /\b(pay|payment|account|iban|raast)\b/i.test(safeDecode(url.search))) return refuse("payment details in a chat link");
	return null;
}

/** A QR code for a web link, as SVG text that scales to its box. Throws PaymentQrRefused for payment codes. */
export async function linkQr(link: string, opts: { margin?: number } = {}): Promise<string> {
	const text = link.trim();
	if (!text || text.length > 1_000) throw new PaymentQrRefused("The link must have 1 to 1000 characters.");
	const why = qrRefusal(text);
	if (why) throw new PaymentQrRefused(why);
	const qrcode = (await import("qrcode-generator")).default;
	const qr = qrcode(0, "M");
	qr.addData(text, "Byte");
	qr.make();
	return qr.createSvgTag({ cellSize: 4, margin: Math.min(8, Math.max(0, opts.margin ?? 4)), scalable: true });
}
