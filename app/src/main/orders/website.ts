import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebsiteWork, type SiteColor, type SiteFile, type WebsiteView } from "@shared/ipc/website";
import type { Order } from "@shared/models";
import { refusalText } from "@shared/orders/rules";
import type { createRepos } from "../db/repos";
import { escapeHtml, type PageInput } from "../render/page";
import type { PngOptions, Rendered } from "../render/render";
import { safeName } from "./cv";

/**
 * Simple shop website (TASK-089, test-only). Code builds one page from the owner's facts. No AI.
 * The page has no scripts, no forms, no web fonts and no outside files. Its only links are tel:,
 * wa.me (WhatsApp) and a Google Maps link the owner pastes. The service is off until the quick earning
 * gate passes (orders/gates.ts): while it is off, Rozi makes no site.
 */

export class WebsiteError extends Error {}

type Repos = ReturnType<typeof createRepos>;
type Saved = WebsiteWork & { files: SiteFile[] };

const e = escapeHtml;
const COLORS: Record<SiteColor, { main: string; soft: string; ink: string }> = {
	teal: { main: "#0F766E", soft: "#F0FDFA", ink: "#134E4A" },
	blue: { main: "#1D4ED8", soft: "#EFF6FF", ink: "#1E3A8A" },
	maroon: { main: "#9F1239", soft: "#FFF1F2", ink: "#4C0519" },
	green: { main: "#15803D", soft: "#F0FDF4", ink: "#14532D" },
};
const WORDS = {
	en: { call: "Call", whatsapp: "WhatsApp", about: "About us", items: "What we offer", visit: "Visit us", hours: "Hours", map: "Open in Google Maps", rs: "Rs" },
	ur: { call: "کال کریں", whatsapp: "واٹس ایپ", about: "ہمارے بارے میں", items: "ہماری خدمات", visit: "ہمارا پتا", hours: "اوقات", map: "گوگل میپس پر دیکھیں", rs: "روپے" },
} as const;

const toAscii = (s: string) => s.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));

/** A Pakistani mobile number as wa.me wants it: 923001234567. null: not a Pakistani mobile number. */
export function waNumber(raw: string): string | null {
	const d = toAscii(raw).replace(/[\s()-]/g, "").replace(/^\+/, "");
	const m = /^(?:0092|92|0)?(3\d{9})$/.exec(d);
	return m ? `92${m[1]}` : null;
}
/** For tel: links: digits and a leading +. */
const telOf = (raw: string) => {
	const d = toAscii(raw).replace(/[^\d+]/g, "");
	return /^\+?\d{7,15}$/.test(d) ? d : null;
};
export const isMapLink = (s: string) => /^https:\/\/(maps\.app\.goo\.gl|goo\.gl\/maps|(www\.)?google\.[a-z.]+\/maps|maps\.google\.[a-z.]+)\/[^\s"'<>]*$/i.test(s);

const price = (p: number) => p.toLocaleString("en-US");
const urSpan = (s: string) => `<span dir="rtl" lang="ur" class="u">${e(s)}</span>`;

/** Both languages: English first, Urdu under it. One language: that one (the other if it is empty). */
function pair(w: WebsiteWork, en: string, ur: string, tag: string, cls = ""): string {
	const c = cls ? ` class="${cls}"` : "";
	const showEn = w.lang !== "ur" ? en : en && !ur ? en : "";
	const showUr = w.lang !== "en" ? ur : ur && !en ? ur : "";
	return [showEn ? `<${tag}${c}>${e(showEn)}</${tag}>` : "", showUr ? `<${tag}${c}>${urSpan(showUr)}</${tag}>` : ""].join("");
}
const label = (w: WebsiteWork, k: keyof (typeof WORDS)["en"]) =>
	w.lang === "en" ? e(WORDS.en[k]) : w.lang === "ur" ? urSpan(WORDS.ur[k]) : `${e(WORDS.en[k])} <span class="sep">·</span> ${urSpan(WORDS.ur[k])}`;

export function siteCss(w: WebsiteWork): string {
	const c = COLORS[w.color];
	return `
*{box-sizing:border-box}
body{margin:0;background:#fff;color:#1F2937;font-family:'Inter Variable','Segoe UI',Roboto,Arial,'Noto Nastaliq Urdu','Jameel Noori Nastaleeq','Urdu Typesetting',sans-serif;line-height:1.5;font-size:16px}
.u{font-family:'Noto Nastaliq Urdu','Jameel Noori Nastaleeq','Urdu Typesetting',serif;line-height:2.1}
.wrap{max-width:720px;margin:0 auto;padding:0 20px}
header{background:${c.main};color:#fff;padding:36px 0 28px;text-align:center}
header h1{margin:0;font-size:32px;line-height:1.2;font-weight:800}
header h1 .u{font-size:28px;font-weight:700}
header p{margin:6px 0 0;color:#ffffffd9}
.btns{display:flex;gap:10px;justify-content:center;flex-wrap:wrap;margin-top:18px}
.btn{display:inline-block;background:#fff;color:${c.ink};text-decoration:none;font-weight:700;border-radius:999px;padding:10px 20px}
.btn.wa{background:#25D366;color:#073B1C}
section{padding:24px 0;border-bottom:1px solid #E5E7EB}
h2{margin:0 0 10px;color:${c.main};font-size:20px}
h2 .sep{color:#9CA3AF}
.about p{margin:0 0 8px;white-space:pre-line}
ul.items{list-style:none;margin:0;padding:0}
ul.items li{display:flex;gap:12px;align-items:baseline;padding:10px 12px;border-radius:10px;background:${c.soft};margin-bottom:8px}
ul.items .n{flex:1;min-width:0}
ul.items .n .u{display:block}
ul.items .p{font-weight:700;color:${c.ink};white-space:nowrap}
.visit p{margin:0 0 6px}
.visit a{color:${c.main};font-weight:600}
footer{padding:18px 0 28px;text-align:center;color:#6B7280;font-size:13px}`;
}

/** The page body. Every owner text goes through escapeHtml. */
export function siteBody(w: WebsiteWork, year: number): string {
	const wa = waNumber(w.whatsapp);
	const tel = telOf(w.phone);
	const items = w.items.filter((i) => i.name || i.nameUr);
	const btns = [tel ? `<a class="btn" href="tel:${e(tel)}">${label(w, "call")}</a>` : "", wa ? `<a class="btn wa" href="https://wa.me/${wa}">${label(w, "whatsapp")}</a>` : ""].join("");
	const itemRow = (i: (typeof items)[number]) => {
		const names = pair(w, i.name, i.nameUr, "span");
		const p = i.price === null ? "" : `<span class="p">${w.lang === "ur" ? `${price(i.price)} ${urSpan(WORDS.ur.rs)}` : `${WORDS.en.rs} ${price(i.price)}`}</span>`;
		return `<li><span class="n">${names}</span>${p}</li>`;
	};
	const about = pair(w, w.about, w.aboutUr, "p");
	const visit = [
		w.hours ? `<p><b>${label(w, "hours")}:</b> ${URDU_ONLY(w.hours) ? urSpan(w.hours) : e(w.hours)}</p>` : "",
		w.address ? `<p>${URDU_ONLY(w.address) ? urSpan(w.address) : e(w.address)}</p>` : "",
		w.phone ? `<p>${tel ? `<a href="tel:${e(tel)}">${e(w.phone)}</a>` : e(w.phone)}</p>` : "",
		isMapLink(w.mapLink) ? `<p><a href="${e(w.mapLink)}">${label(w, "map")}</a></p>` : "",
	].join("");
	return `<header><div class="wrap">${pair(w, w.shopName, w.shopNameUr, "h1")}${pair(w, w.tagline, w.taglineUr, "p")}${btns ? `<div class="btns">${btns}</div>` : ""}</div></header>
<main class="wrap">
${about ? `<section class="about"><h2>${label(w, "about")}</h2>${about}</section>` : ""}
${items.length ? `<section><h2>${label(w, "items")}</h2><ul class="items">${items.map(itemRow).join("")}</ul></section>` : ""}
${visit ? `<section class="visit"><h2>${label(w, "visit")}</h2>${visit}</section>` : ""}
</main>
<footer>© ${year} ${e(w.shopName || w.shopNameUr)}</footer>`;
}
const URDU_ONLY = (s: string) => /[؀-ۿ]/.test(s) && !/[A-Za-z]/.test(s);

/** The CSP of the HTML file: styles inside the file only. No scripts, no outside files, no forms. */
export const SITE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'";

/** The file the shop puts online. */
export function siteHtml(w: WebsiteWork, year: number): string {
	const title = w.shopName || w.shopNameUr;
	const lang = w.lang === "ur" ? "ur" : "en";
	const desc = (w.lang === "ur" ? w.taglineUr || w.tagline : w.tagline || w.taglineUr) || title;
	return `<!doctype html>
<html lang="${lang}" dir="${lang === "ur" ? "rtl" : "ltr"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${SITE_CSP}">
<title>${e(title)}</title>
<meta name="description" content="${e(desc)}">
<style>${siteCss(w)}
</style>
</head>
<body>
${siteBody(w, year)}
</body>
</html>
`;
}

/** The same page in Rozi's locked render window, at phone width. */
export function sitePage(w: WebsiteWork, year: number): PageInput {
	const n = w.items.length;
	const height = Math.min(3200, Math.max(844, 560 + n * 64 + (w.about || w.aboutUr ? 220 : 0) + (w.lang === "both" ? n * 40 : 0)));
	return { lang: w.lang === "ur" ? "ur" : "en", title: w.shopName || w.shopNameUr, body: siteBody(w, year), css: siteCss(w), size: { kind: "px", width: 390, height } };
}

/** Blockers stop the files. Checks are for the owner to look at. */
export function siteProblems(w: WebsiteWork): { blockers: string[]; checks: string[] } {
	const blockers: string[] = [];
	const checks: string[] = [];
	if (!w.shopName && !w.shopNameUr) blockers.push("Type the shop's name.");
	if (!w.phone && !w.whatsapp) blockers.push("Type the shop's phone or WhatsApp number, so customers can reach the shop.");
	if (w.whatsapp && !waNumber(w.whatsapp)) blockers.push("The WhatsApp number is not a Pakistani mobile number, for example 0300 1234567.");
	if (w.phone && !telOf(w.phone)) blockers.push("The phone number has letters or is too short.");
	if (w.mapLink && !isMapLink(w.mapLink)) blockers.push("The map link must be a Google Maps share link (https://maps.app.goo.gl/...). Rozi puts no other links on the site.");
	const all = [w.shopName, w.shopNameUr, w.tagline, w.taglineUr, w.about, w.aboutUr, w.hours, w.address, ...w.items.flatMap((i) => [i.name, i.nameUr])].join("\n");
	const refused = refusalText(all);
	if (refused) blockers.push(refused);
	if (/https?:\/\/|www\./i.test(all)) blockers.push("Remove the link from the text. Only the map link field may have a link.");
	if (w.lang === "both") {
		if (!w.shopName || !w.shopNameUr) checks.push("The shop's name is in one language only.");
		const one = w.items.filter((i) => !i.name || !i.nameUr).map((i) => i.name || i.nameUr);
		if (one.length) checks.push(`In one language only: ${one.join(", ")}.`);
	}
	if (!w.items.length) checks.push("No items or services. The site shows only the shop's name and contact.");
	if (w.items.some((i) => i.price !== null)) checks.push("Read every price with the shop. A wrong price on a website stays there until someone changes it.");
	checks.push("The shop puts the site online, or you do it with the shop's own free account. Rozi does not do it.");
	return { blockers, checks };
}

const FILE_RE = /^Website - .+( \(phone\)\.png|\.html)$/;

export function createWebsiteService(deps: {
	repos: Pick<Repos, "orders" | "serviceWork">;
	workChanged: (orderId: string) => void;
	render: () => { png(i: PageInput, o?: PngOptions): Promise<Rendered> };
	dirFor: (orderId: string) => string;
	/** Why the service is off (quick earning gate). null: on. */
	offReason: (service: string) => string | null;
	openFile?: (path: string) => Promise<void>;
	showInFolder?: (path: string) => void;
	now?: () => Date;
}) {
	const now = () => deps.now?.() ?? new Date();

	const orderOf = (orderId: string): Order => {
		const o = deps.repos.orders.get(orderId);
		if (!o) throw new WebsiteError("Order not found.");
		if (o.service !== "website") throw new WebsiteError("This order is not a shop website order.");
		return o;
	};
	const openOrder = (orderId: string): Order => {
		const o = orderOf(orderId);
		if (o.status !== "open") throw new WebsiteError(o.status === "cancelled" ? "This order is cancelled." : "This order is already delivered. Its site cannot change.");
		return o;
	};
	const load = (o: Order): Saved => {
		const raw = (deps.repos.serviceWork.get(o.id)?.data ?? {}) as Partial<Saved>;
		const base = { shopName: o.customerName };
		const parsed = WebsiteWork.safeParse({ ...base, ...raw });
		return { ...(parsed.success ? parsed.data : WebsiteWork.parse(base)), files: Array.isArray(raw.files) ? raw.files : [] };
	};
	const store = (o: Order, saved: Saved) => {
		const data = saved as unknown as Record<string, unknown>;
		if (deps.repos.serviceWork.get(o.id)) deps.repos.serviceWork.update(o.id, { data });
		else deps.repos.serviceWork.create({ id: o.id, service: "website", data, madeAt: null, model: null });
	};
	const view = (orderId: string): WebsiteView => {
		const o = orderOf(orderId);
		const { files, ...work } = load(o);
		let dir: string | null = null;
		try {
			dir = deps.dirFor(o.id);
		} catch {
			dir = null;
		}
		return { orderId: o.id, work, ...siteProblems(work), files: dir ? files.filter((x) => existsSync(join(dir, x.name))) : [], off: deps.offReason("website") };
	};

	return {
		get: view,

		save(orderId: string, work: WebsiteWork): WebsiteView {
			const o = openOrder(orderId);
			store(o, { ...WebsiteWork.parse(work), files: load(o).files });
			deps.workChanged(o.id);
			return view(o.id);
		},

		async make(orderId: string): Promise<WebsiteView> {
			const o = openOrder(orderId);
			const off = deps.offReason("website");
			if (off) throw new WebsiteError(off);
			const { files, ...w } = load(o);
			const { blockers } = siteProblems(w);
			if (blockers.length) throw new WebsiteError(blockers.join(" "));
			const year = now().getFullYear();
			const dir = deps.dirFor(o.id);
			const base = `Website - ${safeName(w.shopName || w.shopNameUr || o.customerName)}`;
			const at = now().toISOString();
			const html = Buffer.from(siteHtml(w, year), "utf8");
			const png = await deps.render().png(sitePage(w, year), { scale: 2 });
			writeFileSync(join(dir, `${base}.html`), html);
			writeFileSync(join(dir, `${base} (phone).png`), png.bytes);
			const made: SiteFile[] = [
				{ name: `${base}.html`, kind: "html", bytes: html.length, madeAt: at },
				{ name: `${base} (phone).png`, kind: "png", bytes: png.bytes.length, madeAt: at },
			];
			store(o, { ...w, files: [...files.filter((f) => !made.some((m) => m.name === f.name)), ...made] });
			return view(o.id);
		},

		/** The PNG opens. The HTML file is only shown in its folder: Rozi never opens a web page outside its locked page. */
		async open(orderId: string, name: string): Promise<void> {
			const o = orderOf(orderId);
			if (!FILE_RE.test(name) || !load(o).files.some((x) => x.name === name)) throw new WebsiteError("Rozi did not make this file.");
			const path = join(deps.dirFor(o.id), name);
			if (!existsSync(path) || !statSync(path).isFile()) throw new WebsiteError("The file is gone. Make it again.");
			if (name.endsWith(".html")) deps.showInFolder?.(path);
			else await deps.openFile?.(path);
		},
	};
}

export type WebsiteService = ReturnType<typeof createWebsiteService>;
