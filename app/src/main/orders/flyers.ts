import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FLYER_SIZES, FlyerWork, type FlyerFile, type FlyerLang, type FlyerLook, type FlyerView } from "@shared/ipc/flyers";
import type { Order } from "@shared/models";
import type { createRepos } from "../db/repos";
import { icon } from "../docs/graphics";
import { escapeHtml, type PageInput } from "../render/page";
import type { PngOptions, Rendered } from "../render/render";
import { safeName } from "./cv";
import { amountsIn, hasLongNumber } from "./sales-kit";

/**
 * Text-and-template flyers (TASK-082). Code lays out the owner's words on one page: a big colour block,
 * a Lucide icon, a huge headline, an offer badge, up to 6 points, and a contact band. Three looks:
 * sunrise (orange on cream), ocean (teal and coral), mono (black and white, for a photocopy).
 * No AI: every word and price comes from the owner. Code lists every amount for the owner to check.
 */

export class FlyerError extends Error {}

type Repos = ReturnType<typeof createRepos>;

const e = escapeHtml;
/** Urdu text: runs of Latin letters and digits keep their own direction. Cut first, then escape each piece. */
const ur = (s: string) =>
	s
		.split(/([A-Za-z0-9@+%][A-Za-z0-9@+%._:/ ,-]*[A-Za-z0-9%]|[A-Za-z0-9%])/)
		.map((x, i) => (i % 2 ? `<bdi dir="ltr">${e(x)}</bdi>` : e(x)))
		.join("");
const hasUrdu = (s: string) => /[؀-ۿ]/.test(s);
/** Text that may be English or Urdu. Urdu gets the Nastaliq class and its own direction. */
const txt = (s: string, cls = "") => (hasUrdu(s) ? `<span class="u ${cls}" dir="rtl" lang="ur">${ur(s)}</span>` : `<span class="${cls}" dir="ltr">${e(s)}</span>`);

type Palette = { bg: string; ink: string; soft: string; accent: string; blob: string; badgeBg: string; badgeInk: string; bandBg: string; bandInk: string };
const LOOKS: Record<FlyerLook, Palette> = {
	sunrise: { bg: "#FFF7ED", ink: "#431407", soft: "#7C2D12", accent: "#EA580C", blob: "#FED7AA", badgeBg: "#FACC15", badgeInk: "#431407", bandBg: "#EA580C", bandInk: "#FFFFFF" },
	ocean: { bg: "#0B3B3C", ink: "#F0FDFA", soft: "#CCFBF1", accent: "#5EEAD4", blob: "#115E59", badgeBg: "#F97316", badgeInk: "#FFFFFF", bandBg: "#F0FDFA", bandInk: "#0B3B3C" },
	mono: { bg: "#FFFFFF", ink: "#000000", soft: "#262626", accent: "#000000", blob: "#E5E5E5", badgeBg: "#000000", badgeInk: "#FFFFFF", bandBg: "#000000", bandInk: "#FFFFFF" },
};

/** Base font size: A4 is 16 px; other sizes scale with the tighter side. A square page is wide, so its text is 20% bigger. */
const baseFor = (w: number, h: number) => Math.round(16 * Math.min(w / 794, h / 1123) * (w / h > 0.9 ? 1.2 : 1) * 100) / 100;
/** A long headline gets smaller type so it fits in three lines or less. */
const headSize = (s: string) => (s.length > 44 ? 2.7 : s.length > 28 ? 3.3 : 4.2);

/** Picks the text for a page in `lang`: the wanted language first, the other one when it is empty. */
const pick = (en: string, urText: string, lang: FlyerLang) => (lang === "ur" ? urText || en : en || urText);

export function flyerPage(w: FlyerWork): PageInput {
	const { width, height } = FLYER_SIZES[w.size];
	const P = LOOKS[w.look];
	const lang = w.lang;
	const both = lang === "both";

	const shopMain = pick(w.shopName, w.shopNameUr, lang);
	const shopUr = both && w.shopName && w.shopNameUr ? w.shopNameUr : "";
	const headMain = pick(w.headline, w.headlineUr, lang);
	const headUr = both && w.headline && w.headlineUr ? w.headlineUr : "";
	const offer = pick(w.offer, w.offerUr, lang);
	const until = both ? [w.until, w.untilUr].filter(Boolean) : [pick(w.until, w.untilUr, lang)].filter(Boolean);

	const points = w.points
		.filter((p) => p.en || p.ur)
		.map((p) => {
			const lines = both ? [p.en, p.ur].filter(Boolean) : [pick(p.en, p.ur, lang)];
			return `<li><span class="tick">${icon("circle-check", { size: 22, color: P.accent, strokeWidth: 2.25 })}</span><span class="pt">${lines.map((l, i) => txt(l, i ? "pt-2" : "")).join("")}</span></li>`;
		})
		.join("");

	const band = [
		w.phone ? `<span class="f">${icon("phone", { size: 24, color: P.bandInk })}<bdi dir="ltr">${e(w.phone)}</bdi></span>` : "",
		w.address ? `<span class="f">${icon("map-pin", { size: 24, color: P.bandInk })}${txt(w.address)}</span>` : "",
	].join("");

	const body = `<div class="fl">
<div class="blob"></div><div class="blob b2"></div>
<div class="top"><div class="shop">${txt(shopMain)}${shopUr ? txt(shopUr, "shop-ur") : ""}</div></div>
<div class="hero">
<div class="row"><div class="ic">${icon(w.icon, { size: 64, color: P.accent, strokeWidth: 1.75 })}</div>${offer ? `<div class="badge">${txt(offer)}</div>` : ""}</div>
<h1 style="font-size:${headSize(headMain)}em">${txt(headMain)}</h1>
${headUr ? `<div class="hl-ur">${txt(headUr)}</div>` : ""}
${points ? `<ul>${points}</ul>` : ""}
${until.length ? `<div class="until">${icon("calendar", { size: 20, color: P.accent })}${until.map((u) => txt(u)).join('<span class="dot">·</span>')}</div>` : ""}
</div>
${band ? `<div class="band">${band}</div>` : ""}
</div>`;

	const css = `
html,body{background:${P.bg};color:${P.ink}}
body{font-size:${baseFor(width, height)}px}
.fl{position:relative;width:${width}px;height:${height}px;overflow:hidden;display:flex;flex-direction:column}
.u{font-family:'Noto Nastaliq Urdu',serif;font-weight:400}
.blob{position:absolute;inset-inline-end:-22%;top:-16%;width:72%;aspect-ratio:1;border-radius:50%;background:${P.blob}}
.blob.b2{inset-inline-end:auto;inset-inline-start:-14%;top:auto;bottom:-10%;width:38%;opacity:.55}
.top,.hero,.band{position:relative}
.top{padding:2.6em 3em 0}
.shop{display:flex;flex-wrap:wrap;align-items:baseline;gap:.2em .8em;font-size:1.35em;font-weight:800;letter-spacing:.02em;color:${P.soft}}
.shop .u{font-size:1.05em;line-height:1.9}
.hero{flex:1;display:flex;flex-direction:column;justify-content:center;padding:0 3em;gap:.2em}
.row{display:flex;align-items:center;justify-content:space-between;gap:1em;margin-bottom:.6em}
.ic{width:6.2em;height:6.2em;border-radius:50%;border:.22em solid ${P.accent};display:flex;align-items:center;justify-content:center;flex:none}
.ic svg{width:3.6em;height:3.6em}
.badge{background:${P.badgeBg};color:${P.badgeInk};font-weight:900;font-size:2.5em;line-height:1.2;padding:.28em .7em;border-radius:.4em;transform:rotate(-4deg);white-space:nowrap;max-width:70%;overflow:hidden;text-overflow:ellipsis}
.badge .u{font-size:.85em;line-height:1.7}
h1{margin:0;font-weight:900;line-height:1.04;letter-spacing:-.025em;overflow-wrap:anywhere}
h1 .u{line-height:1.8;letter-spacing:0;font-weight:400}
.hl-ur{font-size:2.3em;line-height:1.9;margin-top:.15em}
ul{list-style:none;margin:1.2em 0 0;padding:0;display:flex;flex-direction:column;gap:.5em}
li{display:flex;align-items:flex-start;gap:.6em;font-size:1.3em;line-height:1.35;font-weight:600}
.tick{flex:none;margin-top:.12em}
.tick svg{width:1.1em;height:1.1em}
.pt{display:flex;flex-direction:column}
.pt .u{line-height:1.85}
.pt .pt-2{font-weight:400;font-size:.95em;color:${P.soft}}
.until{display:flex;flex-wrap:wrap;align-items:center;gap:.4em;margin-top:1.3em;font-size:1.15em;font-weight:700;color:${P.soft}}
.until svg{width:1.1em;height:1.1em}
.until .u{line-height:1.85}
.dot{opacity:.6}
.band{background:${P.bandBg};color:${P.bandInk};display:flex;flex-wrap:wrap;justify-content:center;gap:.4em 2.2em;padding:1.2em 3em;font-size:1.35em;font-weight:700}
.band .f{display:inline-flex;align-items:center;gap:.45em}
.band svg{width:1.1em;height:1.1em}
.band .u{line-height:1.8}`;

	return {
		lang: lang === "ur" ? "ur" : "en",
		title: `Flyer - ${w.shopName || w.shopNameUr}`,
		size: { kind: "px", width, height },
		lineHeight: lang === "en" ? 1.4 : 1.8,
		css,
		body,
	};
}

/** Every amount and percent on the flyer, as the owner should read it out to the shop. */
export function flyerAmounts(w: FlyerWork): string[] {
	const all = [w.headline, w.headlineUr, w.offer, w.offerUr, w.until, w.untilUr, ...w.points.flatMap((p) => [p.en, p.ur])]
		.join("\n")
		.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
		.replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
	const rs = amountsIn(all).map((n) => `Rs ${n.toLocaleString("en-US")}`);
	const pct = [...all.matchAll(/(\d+(?:\.\d+)?)\s*(?:%|فیصد|percent)/gi)].map((m) => `${m[1]}%`);
	return [...new Set([...rs, ...pct])];
}

/** What stops the files, and what the owner should look at. Code only. */
export function flyerProblems(w: FlyerWork): { blockers: string[]; checks: string[] } {
	const blockers: string[] = [];
	const checks: string[] = [];
	if (!w.shopName && !w.shopNameUr) blockers.push("Add the shop's name.");
	if (!w.headline && !w.headlineUr) blockers.push("Add a headline.");

	if (w.lang === "both") {
		if (w.headline && !w.headlineUr) checks.push("The headline has no Urdu.");
		if (!w.headline && w.headlineUr) checks.push("The headline has no English.");
		if (w.shopName ? !w.shopNameUr : !!w.shopNameUr) checks.push("The shop's name is in one language only.");
		const half = w.points.filter((p) => !p.en !== !p.ur).length;
		if (half) checks.push(`${half} point${half > 1 ? "s are" : " is"} in one language only.`);
	}
	if (w.lang === "ur" && w.headline && !w.headlineUr) checks.push("No Urdu headline, so the English one shows.");
	if (w.lang === "en" && !w.headline && w.headlineUr) checks.push("No English headline, so the Urdu one shows.");

	const amounts = flyerAmounts(w);
	if (amounts.length) checks.push(`Amounts on the flyer: ${amounts.join(", ")}. Check each one with the shop.`);
	const words = [w.headline, w.offer, w.until, ...w.points.map((p) => p.en)].join(" ");
	if (hasLongNumber(words + " " + [w.headlineUr, w.offerUr, w.untilUr, ...w.points.map((p) => p.ur)].join(" "))) checks.push("A long number is in the text. Put the phone number in the Phone box.");
	if (!w.phone) checks.push("No phone number. Customers cannot call or WhatsApp the shop.");

	const n = w.points.filter((p) => p.en || p.ur).length;
	const lines = n * (w.lang === "both" ? 2 : 1) + (w.lang === "both" && w.headlineUr ? 2 : 0);
	const room = w.size === "a4" ? 12 : w.size === "square" ? 9 : 10;
	if (lines > room) checks.push("Many words for this size. Look at the page: text that does not fit is cut off.");
	if (w.offer.length > 14 || w.offerUr.length > 14) checks.push("The offer badge is long. Keep it short, for example \"20% OFF\".");
	if (blockers.length === 0) checks.push("Read every word and price with the shop before you print.");
	return { blockers, checks };
}

const FILE_RE = /^Flyer - .+\.(pdf|png)$/;
type Saved = FlyerWork & { files: FlyerFile[] };

export function createFlyerService(deps: {
	repos: Pick<Repos, "orders" | "serviceWork">;
	workChanged: (orderId: string) => void;
	render: () => { pdf(i: PageInput): Promise<Rendered>; png(i: PageInput, o?: PngOptions): Promise<Rendered> };
	dirFor: (orderId: string) => string;
	openFile?: (path: string) => Promise<void>;
	now?: () => Date;
}) {
	const now = () => deps.now?.() ?? new Date();

	const orderOf = (orderId: string): Order => {
		const o = deps.repos.orders.get(orderId);
		if (!o) throw new FlyerError("Order not found.");
		if (o.service !== "flyer") throw new FlyerError("This order is not a flyer order.");
		return o;
	};
	const openOrder = (orderId: string): Order => {
		const o = orderOf(orderId);
		if (o.status !== "open") throw new FlyerError(o.status === "cancelled" ? "This order is cancelled." : "This order is already delivered. Its flyer cannot change.");
		return o;
	};

	const load = (o: Order): Saved => {
		const raw = (deps.repos.serviceWork.get(o.id)?.data ?? {}) as Partial<Saved>;
		const base = { shopName: o.customerName };
		const parsed = FlyerWork.safeParse({ ...base, ...raw });
		return { ...(parsed.success ? parsed.data : FlyerWork.parse(base)), files: Array.isArray(raw.files) ? raw.files : [] };
	};
	const store = (o: Order, saved: Saved) => {
		const data = saved as unknown as Record<string, unknown>;
		if (deps.repos.serviceWork.get(o.id)) deps.repos.serviceWork.update(o.id, { data });
		else deps.repos.serviceWork.create({ id: o.id, service: "flyer", data, madeAt: null, model: null });
	};
	const view = (orderId: string): FlyerView => {
		const o = orderOf(orderId);
		const { files, ...work } = load(o);
		let dir: string | null = null;
		try {
			dir = deps.dirFor(o.id);
		} catch {
			dir = null;
		}
		return { orderId: o.id, work, ...flyerProblems(work), files: dir ? files.filter((x) => existsSync(join(dir, x.name))) : [] };
	};

	return {
		get: view,

		save(orderId: string, work: FlyerWork): FlyerView {
			const o = openOrder(orderId);
			store(o, { ...FlyerWork.parse(work), files: load(o).files });
			deps.workChanged(o.id);
			return view(o.id);
		},

		async preview(orderId: string): Promise<{ png: string; width: number; height: number }> {
			const { files: _, ...w } = load(orderOf(orderId));
			if (!w.headline && !w.headlineUr) throw new FlyerError("Add a headline.");
			const r = await deps.render().png(flyerPage(w));
			return { png: r.bytes.toString("base64"), width: r.width, height: r.height };
		},

		/** Writes the RGB PDF (one page, for print) and the PNG (sharp at 2x for paper sizes, 1080 for square). */
		async make(orderId: string): Promise<FlyerView> {
			const o = openOrder(orderId);
			const { files, ...w } = load(o);
			const { blockers } = flyerProblems(w);
			if (blockers.length) throw new FlyerError(blockers.join(" "));
			const page = flyerPage(w);
			const dir = deps.dirFor(o.id);
			const base = `Flyer - ${safeName(w.shopName || w.shopNameUr || o.customerName)}`;
			const at = now().toISOString();
			const pdf = await deps.render().pdf(page);
			const png = await deps.render().png(page, { scale: FLYER_SIZES[w.size].pngScale });
			writeFileSync(join(dir, `${base}.pdf`), pdf.bytes);
			writeFileSync(join(dir, `${base}.png`), png.bytes);
			const made: FlyerFile[] = [
				{ name: `${base}.pdf`, kind: "pdf", bytes: pdf.bytes.length, madeAt: at },
				{ name: `${base}.png`, kind: "png", bytes: png.bytes.length, madeAt: at, width: png.width, height: png.height },
			];
			store(o, { ...w, files: [...files.filter((f) => !made.some((m) => m.name === f.name)), ...made] });
			return view(o.id);
		},

		async open(orderId: string, name: string): Promise<void> {
			const o = orderOf(orderId);
			if (!FILE_RE.test(name) || !load(o).files.some((x) => x.name === name)) throw new FlyerError("Rozi did not make this file.");
			const path = join(deps.dirFor(o.id), name);
			if (!existsSync(path) || !statSync(path).isFile()) throw new FlyerError("The file is gone. Make it again.");
			await deps.openFile?.(path);
		},
	};
}

export type FlyerService = ReturnType<typeof createFlyerService>;
