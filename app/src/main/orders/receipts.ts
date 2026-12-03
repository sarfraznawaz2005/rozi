import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OrderView } from "@shared/ipc/orders";
import { ReceiptBusiness, ReceiptLang, type ReceiptFile, type ReceiptView } from "@shared/ipc/receipts";
import type { createRepos } from "../db/repos";
import { escapeHtml, type PageInput } from "../render/page";
import type { PngOptions, Rendered } from "../render/render";
import { safeName } from "./cv";

/**
 * Receipts (TASK-073). One receipt per order with a stable number. It lists the price, every payment
 * (date, Raast or wallet, amount), the total paid, and the money still due or "Paid in full".
 * English or Urdu. Made again after a new payment; the new file replaces the old one.
 */

export class ReceiptError extends Error {}

type Repos = ReturnType<typeof createRepos>;
export const RECEIPT_SETTINGS_KEY = "receipts.business";

/** Shown on one receipt. Older payments are added into one line. */
const MAX_LINES = 10;
const SIZE = { kind: "px", width: 720, height: 1000 } as const;

const W = {
	en: {
		receipt: "Receipt",
		no: "Receipt no.",
		date: "Date",
		customer: "Customer",
		service: "Work",
		price: "Price",
		payments: "Payments",
		earlier: (n: number) => `${n} earlier payments`,
		paid: "Total paid",
		due: "Balance due",
		full: "Paid in full",
		delivered: "Delivered",
		thanks: "Thank you.",
		method: { raast: "Raast", wallet: "Mobile wallet" },
		rs: (n: string) => `Rs ${n}`,
	},
	ur: {
		receipt: "رسید",
		no: "رسید نمبر",
		date: "تاریخ",
		customer: "گاہک",
		service: "کام",
		price: "کل قیمت",
		payments: "ادائیگیاں",
		earlier: (n: number) => `پہلے کی ${n} ادائیگیاں`,
		paid: "کل ادا شدہ",
		due: "باقی رقم",
		full: "پوری رقم ادا ہو گئی",
		delivered: "کام دے دیا گیا",
		thanks: "شکریہ۔",
		method: { raast: "راست", wallet: "موبائل والٹ" },
		rs: (n: string) => `Rs ${n}`,
	},
};

/** Service names on an Urdu receipt. */
const SERVICE_UR: Record<string, string> = {
	cv: "سی وی اور کور لیٹر",
	translation: "انگریزی اردو ترجمہ",
	"social-posts": "دکان کی سوشل میڈیا پوسٹس",
	flyer: "فلائر",
	excel: "ایکسل شیٹ",
	menu: "مینو یا ریٹ لسٹ",
	worksheet: "ورک شیٹس یا پرچے",
	"google-profile": "گوگل بزنس پروفائل",
	"whatsapp-setup": "واٹس ایپ بزنس سیٹ اپ",
	subtitles: "سب ٹائٹلز اور اردو تحریر",
	property: "پراپرٹی کا اشتہار",
	"personal-statement": "پرسنل اسٹیٹمنٹ کی درستی",
	website: "دکان کی ویب سائٹ",
	other: "دیگر کام",
};
const SERVICE_EN: Record<string, string> = {
	cv: "CV and cover letter",
	translation: "English-Urdu translation",
	"social-posts": "Shop social posts",
	flyer: "Flyer",
	excel: "Excel sheet",
	menu: "Menu or price list",
	worksheet: "Worksheets or exam papers",
	"google-profile": "Google Business Profile setup",
	"whatsapp-setup": "WhatsApp Business setup",
	subtitles: "Subtitles and Urdu copy",
	property: "Property listing",
	"personal-statement": "Personal statement editing",
	website: "Simple shop website",
	other: "Other work",
};

/** The same number for every receipt of the order: the day it was made and the end of its id. */
export function receiptNumber(o: Pick<OrderView, "id" | "createdAt">): string {
	const d = new Date(o.createdAt);
	const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
	return `R-${day}-${o.id.replace(/[^A-Za-z0-9]/g, "").slice(-5).toUpperCase()}`;
}

const e = escapeHtml;
const ltr = (s: string) => `<bdi dir="ltr">${e(s)}</bdi>`;
/** Text in a page of `lang`. On an Urdu page, Latin letters and digits keep their own direction. */
const t = (s: string, lang: ReceiptLang) =>
	lang === "ur"
		? s
				.split(/([A-Za-z0-9@+][A-Za-z0-9@+._:/ ,-]*[A-Za-z0-9]|[A-Za-z0-9])/)
				.map((x, i) => (i % 2 ? ltr(x) : e(x)))
				.join("")
		: e(s);
const money = (n: number, lang: ReceiptLang) => ltr(W[lang].rs(n.toLocaleString("en-US")));
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

const CSS = `
.r{padding:40px 44px;height:1000px;display:flex;flex-direction:column}
.top{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;border-bottom:2px solid #0F766E;padding-bottom:14px}
.biz{font-size:22px;font-weight:800}
.biz-phone{font-size:13px;color:#475569;margin-top:2px}
.title{font-size:26px;font-weight:800;color:#0F766E;text-align:end}
.meta{font-size:13px;color:#475569;text-align:end}
.who{display:grid;grid-template-columns:auto 1fr;gap:4px 16px;margin:18px 0 10px;font-size:14.5px}
.who .k{color:#64748B}
table{width:100%;border-collapse:collapse;font-size:14px;margin-top:8px}
th{text-align:start;color:#64748B;font-weight:600;font-size:12.5px;border-bottom:1px solid #CBD5E1;padding:6px 4px}
td{padding:7px 4px;border-bottom:1px solid #E2E8F0}
.num{text-align:end;font-variant-numeric:tabular-nums;white-space:nowrap}
.sum{margin-top:14px;margin-inline-start:auto;width:300px;font-size:15px}
.sum div{display:flex;justify-content:space-between;padding:4px 0}
.sum .big{font-weight:800;font-size:18px;border-top:2px solid #0F766E;margin-top:4px;padding-top:8px}
.sum .ok{color:#0F766E}
.sum .owe{color:#B91C1C}
.foot{margin-top:auto;text-align:center;color:#475569;font-size:14px;border-top:1px solid #E2E8F0;padding-top:12px}
`;
const CSS_UR = `
.r{padding:36px 44px}
.biz{font-weight:700}
.title{font-weight:700}
.who{font-size:16px;gap:2px 16px}
table{font-size:15px}
th{font-size:14px}
td{padding:4px}
.sum{font-size:16px}
.sum .big{font-size:19px}
`;

/** The receipt page. Fixed size: 720 x 1000 px (a PNG at 2x is 1440 x 2000). */
export function receiptPage(o: OrderView, business: ReceiptBusiness, lang: ReceiptLang, today: Date): PageInput {
	const L = W[lang];
	const service = (lang === "ur" ? SERVICE_UR : SERVICE_EN)[o.service] ?? o.service;
	const pays = o.payments;
	const shown = pays.slice(-MAX_LINES);
	const older = pays.slice(0, pays.length - shown.length);
	const rows = [
		...(older.length ? [`<tr><td>${t(L.earlier(older.length), lang)}</td><td></td><td class="num">${money(older.reduce((n, p) => n + p.amountPkr, 0), lang)}</td></tr>`] : []),
		...shown.map((p) => `<tr><td>${ltr(day(p.paidAt))}</td><td>${e(L.method[p.method])}</td><td class="num">${money(p.amountPkr, lang)}</td></tr>`),
	].join("");
	const due = o.pricePkr - o.paidPkr;
	const body = `<div class="r">
<div class="top">
  <div><div class="biz">${t(business.name, lang)}</div>${business.phone ? `<div class="biz-phone">${ltr(business.phone)}</div>` : ""}</div>
  <div><div class="title">${L.receipt}</div><div class="meta">${L.no}: ${ltr(receiptNumber(o))}</div><div class="meta">${L.date}: ${ltr(day(today.toISOString()))}</div></div>
</div>
<div class="who">
  <span class="k">${L.customer}</span><span>${t(o.customerName, lang)}</span>
  <span class="k">${L.service}</span><span>${t(service, lang)}</span>
  ${o.deliveredAt ? `<span class="k">${L.delivered}</span><span>${ltr(day(o.deliveredAt))}</span>` : ""}
</div>
<div class="k" style="color:#64748B;font-size:13px;margin-top:6px">${L.payments}</div>
<table><thead><tr><th>${L.date}</th><th>${lang === "ur" ? "طریقہ" : "Method"}</th><th class="num">${lang === "ur" ? "رقم" : "Amount"}</th></tr></thead><tbody>${rows}</tbody></table>
<div class="sum">
  <div><span>${L.price}</span><span class="num">${money(o.pricePkr, lang)}</span></div>
  <div><span>${L.paid}</span><span class="num">${money(o.paidPkr, lang)}</span></div>
  ${due > 0 ? `<div class="big owe"><span>${L.due}</span><span class="num">${money(due, lang)}</span></div>` : `<div class="big ok"><span>${L.full}</span><span class="num">✓</span></div>`}
</div>
<div class="foot">${L.thanks}${business.phone ? ` ${ltr(business.phone)}` : ""}</div>
</div>`;
	return { lang, title: `${L.receipt} ${receiptNumber(o)}`, size: SIZE, css: lang === "ur" ? CSS + CSS_UR : CSS, body };
}

const FILE_RE = /^Receipt - .+\.(pdf|png)$/;

export function createReceiptService(deps: {
	repos: Pick<Repos, "settings">;
	/** The order with its payments. Throws when there is no such order. */
	getOrder: (orderId: string) => OrderView;
	render: () => { pdf(i: PageInput): Promise<Rendered>; png(i: PageInput, o?: PngOptions): Promise<Rendered> };
	dirFor: (orderId: string) => string;
	openFile?: (path: string) => Promise<void>;
	now?: () => Date;
}) {
	const now = () => deps.now?.() ?? new Date();
	const saved = (): { business: ReceiptBusiness; lang: ReceiptLang } => {
		const raw = (deps.repos.settings.get(RECEIPT_SETTINGS_KEY) ?? {}) as { business?: unknown; lang?: unknown };
		const b = ReceiptBusiness.safeParse(raw.business ?? {});
		const l = ReceiptLang.safeParse(raw.lang);
		return { business: b.success ? b.data : { name: "", phone: "" }, lang: l.success ? l.data : "en" };
	};
	const blockedFor = (o: OrderView): string | null => (o.cancelledAt ? "This order is cancelled. Rozi does not make a receipt for it." : o.paidPkr <= 0 ? "Record a payment first. A receipt shows what the customer paid." : null);
	const baseName = (o: OrderView) => `Receipt - ${safeName(o.customerName)}`;
	const filesOf = (o: OrderView): ReceiptFile[] => {
		let dir: string;
		try {
			dir = deps.dirFor(o.id);
		} catch {
			return [];
		}
		return (["pdf", "png"] as const)
			.map((kind) => ({ kind, name: `${baseName(o)}.${kind}` }))
			.filter((f) => existsSync(join(dir, f.name)))
			.map((f) => ({ ...f, bytes: statSync(join(dir, f.name)).size }));
	};
	const view = (o: OrderView): ReceiptView => ({ orderId: o.id, number: receiptNumber(o), ...saved(), blocked: blockedFor(o), files: filesOf(o) });
	const ready = (orderId: string, business: ReceiptBusiness): OrderView => {
		const o = deps.getOrder(orderId);
		const why = blockedFor(o);
		if (why) throw new ReceiptError(why);
		if (!business.name.trim()) throw new ReceiptError("Type your business name. It goes at the top of the receipt.");
		return o;
	};

	return {
		get: (orderId: string): ReceiptView => view(deps.getOrder(orderId)),

		async preview(orderId: string, business: ReceiptBusiness, lang: ReceiptLang): Promise<{ png: string; width: number; height: number }> {
			const o = ready(orderId, business);
			const r = await deps.render().png(receiptPage(o, business, lang, now()));
			return { png: r.bytes.toString("base64"), width: r.width, height: r.height };
		},

		async make(orderId: string, business: ReceiptBusiness, lang: ReceiptLang): Promise<ReceiptView> {
			const b = ReceiptBusiness.parse(business);
			const o = ready(orderId, b);
			deps.repos.settings.set(RECEIPT_SETTINGS_KEY, { business: b, lang });
			const page = receiptPage(o, b, lang, now());
			const dir = deps.dirFor(o.id);
			const pdf = await deps.render().pdf(page);
			const png = await deps.render().png(page, { scale: 2 });
			writeFileSync(join(dir, `${baseName(o)}.pdf`), pdf.bytes);
			writeFileSync(join(dir, `${baseName(o)}.png`), png.bytes);
			return view(o);
		},

		async open(orderId: string, name: string): Promise<void> {
			const o = deps.getOrder(orderId);
			if (!FILE_RE.test(name) || !filesOf(o).some((f) => f.name === name)) throw new ReceiptError("Rozi did not make this file.");
			await deps.openFile?.(join(deps.dirFor(o.id), name));
		},
	};
}

export type ReceiptService = ReturnType<typeof createReceiptService>;
