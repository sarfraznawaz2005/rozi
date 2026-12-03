import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MenuWork, type MenuFile, type MenuItem, type MenuLang, type MenuSection, type MenuStyle, type MenuView } from "@shared/ipc/menus";
import type { Order } from "@shared/models";
import type { createRepos } from "../db/repos";
import { escapeHtml, type PageInput } from "../render/page";
import type { PngOptions, Rendered } from "../render/render";
import { safeName } from "./cv";

/**
 * Menus and price lists (TASK-080). Code lays out the owner's sections and items on an A4 page in
 * English, Urdu, or both. Three looks: classic (cream and brown), bold (teal header), plain (black and
 * white, for a photocopy). No AI: every name and price comes from the owner, and code checks for missing
 * prices, missing Urdu or English names, and price columns that do not match.
 */

export class MenuError extends Error {}

type Repos = ReturnType<typeof createRepos>;

const WORDS = {
	en: { menu: "Menu", prices: "Price list", phone: "Phone", rs: "Rs" },
	ur: { menu: "مینو", prices: "ریٹ لسٹ", phone: "فون", rs: "روپے" },
} as const;

const e = escapeHtml;
/** Urdu text: runs of Latin letters and digits keep their own direction. Cut first, then escape each piece. */
const ur = (s: string) =>
	s
		.split(/([A-Za-z0-9@+][A-Za-z0-9@+._:/ ,-]*[A-Za-z0-9]|[A-Za-z0-9])/)
		.map((x, i) => (i % 2 ? `<bdi dir="ltr">${e(x)}</bdi>` : e(x)))
		.join("");
const urSpan = (s: string, cls = "u") => `<span class="${cls}" dir="rtl" lang="ur">${ur(s)}</span>`;
const price = (p: number | null | undefined) => (p === null || p === undefined ? "–" : p.toLocaleString("en-US", { maximumFractionDigits: 2 }));

const LOOK: Record<MenuStyle, string> = {
	classic: `
html,body{background:#FFF8EC;color:#3B2414}
.page{padding:44px 48px}
.head{text-align:center;border-bottom:2px solid #B45309;padding-bottom:14px;margin-bottom:18px}
.kind{color:#B45309;letter-spacing:.2em;text-transform:uppercase;font-size:12px;font-weight:600}
.shop{font-size:34px;font-weight:800;letter-spacing:-.01em;margin:2px 0}
.shop-ur{font-size:28px;color:#7C2D12}
.contact{font-size:13px;color:#6B4B33}
h2{color:#9A3412;border-bottom:1px dashed #D6A26C}
.item .lead{border-bottom:1px dotted #C9A27A}
.price{color:#3B2414}
.foot{border-top:2px solid #B45309;color:#6B4B33}`,
	bold: `
html,body{background:#fff;color:#0F1E1C}
.page{padding:0 0 36px}
.head{background:#0F766E;color:#fff;text-align:center;padding:30px 48px 22px;margin-bottom:22px}
.kind{color:#99F6E4;letter-spacing:.2em;text-transform:uppercase;font-size:12px;font-weight:700}
.shop{font-size:38px;font-weight:800;margin:2px 0}
.shop-ur{font-size:30px;color:#fff}
.contact{font-size:13.5px;color:#CCFBF1}
.body,.foot{margin:0 48px}
h2{background:#0F766E;color:#fff;border-radius:6px;padding:2px 12px}
h2 .cols{color:#CCFBF1}
.item .lead{border-bottom:1px dotted #94A3B8}
.price{color:#0F766E;font-weight:700}
.foot{border-top:3px solid #0F766E;color:#334155}`,
	plain: `
html,body{background:#fff;color:#000}
.page{padding:40px 44px}
.head{text-align:center;border-bottom:2px solid #000;padding-bottom:12px;margin-bottom:16px}
.kind{letter-spacing:.2em;text-transform:uppercase;font-size:12px;font-weight:600}
.shop{font-size:32px;font-weight:800;margin:2px 0}
.shop-ur{font-size:26px}
.contact{font-size:13px}
h2{border-bottom:1.5px solid #000}
.item .lead{border-bottom:1px dotted #777}
.foot{border-top:1.5px solid #000}`,
};

const BASE = `
.u{font-family:'Noto Nastaliq Urdu',serif}
.contact{display:flex;flex-wrap:wrap;justify-content:center;gap:2px 18px;margin-top:6px}
.cols2{column-count:2;column-gap:34px}
.sec{break-inside:avoid;margin:0 0 16px}
h2{font-size:17px;font-weight:700;margin:0 0 8px;padding-bottom:3px;display:flex;align-items:baseline;gap:10px}
h2 .t{flex:1}
h2 .u{font-weight:400;font-size:17px}
.cols{display:flex;font-size:11.5px;font-weight:600;opacity:.85}
.cols span,.price{width:74px;text-align:end;flex:none;font-variant-numeric:tabular-nums}
.item{display:flex;align-items:baseline;gap:10px;margin:3px 0;break-inside:avoid;font-size:14.5px}
.item .name{font-weight:600}
.item .u{font-weight:400;font-size:15px}
.item .lead{flex:1;min-width:12px;align-self:center;height:0;margin-top:6px}
.item .note{display:block;font-size:12px;font-weight:400;opacity:.75}
.prices{display:flex;flex:none}
.foot{margin-top:18px;padding-top:10px;text-align:center;font-size:13px}
`;
/** Urdu needs more room, and no upper case. */
const UR_ONLY = `
.kind{letter-spacing:0;font-size:15px}
.shop{font-size:34px;font-weight:700}
h2{font-size:19px;line-height:2}
.item{font-size:16px;margin:1px 0}
.item .name{font-weight:700}
.cols{font-size:13px}
.item .note{margin:8px 0 14px;line-height:1.5}`;

/** Common price column names, written the way Urdu menus in Pakistan write them. */
const COLUMN_UR: Record<string, string> = { half: "ہاف", full: "فل", small: "سمال", medium: "میڈیم", large: "لارج", regular: "ریگولر", single: "سنگل", double: "ڈبل", plate: "پلیٹ" };
const columnFor = (c: string, lang: MenuLang) => (lang === "ur" ? (COLUMN_UR[c.trim().toLowerCase()] ?? c) : c);

const nameFor = (i: MenuItem, lang: MenuLang) => (lang === "ur" ? i.nameUr || i.name : i.name || i.nameUr);
const titleFor = (s: MenuSection, lang: MenuLang) => (lang === "ur" ? s.titleUr || s.title : s.title || s.titleUr);
/** Text that may be English or Urdu, shown on a page in `lang`. */
function text(s: string, lang: MenuLang, cls = ""): string {
	const u = /[؀-ۿ]/.test(s);
	if (lang === "ur") return cls ? `<span class="${cls}">${ur(s)}</span>` : ur(s);
	if (u) return urSpan(s, cls ? `u ${cls}` : "u");
	return cls ? `<span class="${cls}">${e(s)}</span>` : e(s);
}

function itemHtml(i: MenuItem, s: MenuSection, lang: MenuLang): string {
	const n = Math.max(s.columns.length, i.prices.length, 1);
	const prices = Array.from({ length: n }, (_, k) => `<span class="price"><bdi dir="ltr">${price(i.prices[k])}</bdi></span>`).join("");
	const note = i.note ? `<span class="note">${text(i.note, lang)}</span>` : "";
	let name: string;
	if (lang === "both") {
		const en = i.name ? `<span class="name">${e(i.name)}</span>` : "";
		const u = i.nameUr ? urSpan(i.nameUr, "u name") : "";
		name = `<span>${[en, u].filter(Boolean).join(" &nbsp;")}${note}</span>`;
	} else name = `<span>${text(nameFor(i, lang), lang, "name")}${note}</span>`;
	return `<div class="item">${name}<span class="lead"></span><span class="prices">${prices}</span></div>`;
}

function sectionHtml(s: MenuSection, lang: MenuLang): string {
	const cols = s.columns.length ? `<span class="cols">${s.columns.map((c) => `<span>${text(columnFor(c, lang), lang)}</span>`).join("")}</span>` : "";
	let title = "";
	if (lang === "both") title = [s.title ? e(s.title) : "", s.titleUr ? urSpan(s.titleUr) : ""].filter(Boolean).join(" &nbsp;");
	else if (titleFor(s, lang)) title = text(titleFor(s, lang), lang);
	const head = title || cols ? `<h2><span class="t">${title}</span>${cols}</h2>` : "";
	return `<div class="sec">${head}${s.items.map((i) => itemHtml(i, s, lang)).join("")}</div>`;
}

/** The menu as one A4 page (more pages when it is long). */
export function menuPage(w: MenuWork): PageInput {
	const lang = w.lang;
	const kind = (l: "en" | "ur") => WORDS[l][w.kind];
	const kindLine = lang === "both" ? `${kind("en")} · ${urSpan(kind("ur"))}` : lang === "ur" ? kind("ur") : kind("en");
	const shopEn = lang === "ur" ? "" : w.shopName || (lang === "en" ? w.shopNameUr : "");
	const shopUr = lang === "en" ? "" : w.shopNameUr || (lang === "ur" ? w.shopName : "");
	const shop = [shopEn ? `<div class="shop">${text(shopEn, lang)}</div>` : "", shopUr ? `<div class="shop shop-ur">${text(shopUr, lang)}</div>` : ""].join("");
	const contact = [w.phone ? `<span><bdi dir="ltr">${e(w.phone)}</bdi></span>` : "", w.address ? `<span>${text(w.address, lang)}</span>` : ""].join("");
	const sections = w.sections.filter((s) => s.items.length);
	const count = sections.reduce((n, s) => n + s.items.length, 0);
	const two = lang !== "both" && count >= 16 && sections.length > 1 && sections.every((s) => s.columns.length <= 1);
	const body = `<div class="page">
<div class="head"><div class="kind">${kindLine}</div>${shop}${contact ? `<div class="contact">${contact}</div>` : ""}</div>
<div class="body${two ? " cols2" : ""}">${sections.map((s) => sectionHtml(s, lang)).join("")}</div>
${w.footer || w.phone ? `<div class="foot">${w.footer ? text(w.footer, lang) : ""}${w.footer && w.phone ? " · " : ""}${w.phone ? `${WORDS[lang === "ur" ? "ur" : "en"].phone}: <bdi dir="ltr">${e(w.phone)}</bdi>` : ""}</div>` : ""}
</div>`;
	return {
		lang: lang === "ur" ? "ur" : "en",
		title: `${kind(lang === "ur" ? "ur" : "en")} - ${w.shopName || w.shopNameUr}`,
		size: { kind: "a4" },
		lineHeight: lang === "en" ? 1.45 : 1.8,
		css: BASE + LOOK[w.style] + (lang === "ur" ? UR_ONLY : ""),
		body,
	};
}

/** What stops the files, and what the owner should look at. Code only. */
export function menuProblems(w: MenuWork): { blockers: string[]; checks: string[] } {
	const blockers: string[] = [];
	const checks: string[] = [];
	const items = w.sections.flatMap((s) => s.items.map((i) => ({ s, i })));
	if (!items.length) blockers.push("Add at least one item.");
	if (!w.shopName && !w.shopNameUr) blockers.push("Add the shop's name.");
	const label = (i: MenuItem) => i.name || i.nameUr;
	const list = (xs: string[]) => (xs.length > 4 ? `${xs.slice(0, 4).join(", ")} and ${xs.length - 4} more` : xs.join(", "));
	const add = (xs: string[], msg: string) => xs.length && checks.push(`${msg}: ${list(xs)}.`);

	add(items.filter(({ i }) => !i.prices.length || i.prices.every((p) => p === null)).map(({ i }) => label(i)), "No price yet, so a dash shows. Ask the shop");
	add(items.filter(({ i }) => i.prices.some((p) => p === 0)).map(({ i }) => label(i)), "Price is 0. Is that right");
	add(
		items.filter(({ s, i }) => i.prices.length > 1 && i.prices.length > s.columns.length).map(({ i }) => label(i)),
		'More prices than column names. Add names to the section line, for example "# Karahi | Half / Full"',
	);
	add(
		items.filter(({ s, i }) => s.columns.length > 1 && i.prices.length && i.prices.length < s.columns.length).map(({ i }) => label(i)),
		"Fewer prices than columns, so a dash shows",
	);
	if (w.lang === "both") {
		add(items.filter(({ i }) => !i.nameUr).map(({ i }) => i.name), "No Urdu name");
		add(items.filter(({ i }) => !i.name).map(({ i }) => i.nameUr), "No English name");
		if (!w.shopName || !w.shopNameUr) checks.push("The shop's name is in one language only.");
	}
	if (w.lang === "ur") add(items.filter(({ i }) => !i.nameUr).map(({ i }) => i.name), "No Urdu name, so the English name shows");
	if (w.lang === "en") add(items.filter(({ i }) => !i.name).map(({ i }) => i.nameUr), "No English name, so the Urdu name shows");
	const twice = w.sections.flatMap((s) => {
		const seen = new Set<string>();
		return s.items.map(label).filter((n) => {
			const k = n.toLowerCase();
			return seen.has(k) || !seen.add(k);
		});
	});
	add(twice, "Written twice in the same section");
	if (items.length) checks.push("Read every name and price with the shop before you print.");
	return { blockers, checks };
}

/** How many pages a Chromium PDF has. */
export function pdfPageCount(pdf: Uint8Array): number {
	return (Buffer.from(pdf).toString("latin1").match(/\/Type\s*\/Page(?![s\w])/g) ?? []).length;
}

const FILE_RE = /^(Menu|Price list) - .+\.(pdf|png)$/;
type Saved = MenuWork & { files: MenuFile[] };

export function createMenuService(deps: {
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
		if (!o) throw new MenuError("Order not found.");
		if (o.service !== "menu") throw new MenuError("This order is not a menu or price list order.");
		return o;
	};
	const openOrder = (orderId: string): Order => {
		const o = orderOf(orderId);
		if (o.status !== "open") throw new MenuError(o.status === "cancelled" ? "This order is cancelled." : "This order is already delivered. Its menu cannot change.");
		return o;
	};

	const load = (o: Order): Saved => {
		const raw = (deps.repos.serviceWork.get(o.id)?.data ?? {}) as Partial<Saved>;
		const base = { kind: /price list|rate list|rates|ریٹ|قیمت/i.test(o.request) ? "prices" : "menu", shopName: o.customerName };
		const parsed = MenuWork.safeParse({ ...base, ...raw });
		return { ...(parsed.success ? parsed.data : MenuWork.parse(base)), files: Array.isArray(raw.files) ? raw.files : [] };
	};
	const store = (o: Order, saved: Saved) => {
		const data = saved as unknown as Record<string, unknown>;
		if (deps.repos.serviceWork.get(o.id)) deps.repos.serviceWork.update(o.id, { data });
		else deps.repos.serviceWork.create({ id: o.id, service: "menu", data, madeAt: null, model: null });
	};
	const view = (orderId: string): MenuView => {
		const o = orderOf(orderId);
		const { files, ...work } = load(o);
		let dir: string | null = null;
		try {
			dir = deps.dirFor(o.id);
		} catch {
			dir = null;
		}
		return { orderId: o.id, work, ...menuProblems(work), files: dir ? files.filter((x) => existsSync(join(dir, x.name))) : [] };
	};

	return {
		get: view,

		save(orderId: string, work: MenuWork): MenuView {
			const o = openOrder(orderId);
			store(o, { ...MenuWork.parse(work), files: load(o).files });
			deps.workChanged(o.id);
			return view(o.id);
		},

		async preview(orderId: string): Promise<{ png: string; width: number; height: number }> {
			const { files: _, ...w } = load(orderOf(orderId));
			if (!w.sections.some((s) => s.items.length)) throw new MenuError("Add at least one item.");
			const r = await deps.render().png(menuPage(w));
			return { png: r.bytes.toString("base64"), width: r.width, height: r.height };
		},

		/** Writes the PDF (all pages, for print) and a sharp PNG of page 1 (for WhatsApp). */
		async make(orderId: string): Promise<MenuView> {
			const o = openOrder(orderId);
			const { files, ...w } = load(o);
			const { blockers } = menuProblems(w);
			if (blockers.length) throw new MenuError(blockers.join(" "));
			const page = menuPage(w);
			const dir = deps.dirFor(o.id);
			const base = `${w.kind === "menu" ? "Menu" : "Price list"} - ${safeName(w.shopName || w.shopNameUr || o.customerName)}`;
			const at = now().toISOString();
			const pdf = await deps.render().pdf(page);
			const png = await deps.render().png(page, { scale: 2 });
			writeFileSync(join(dir, `${base}.pdf`), pdf.bytes);
			writeFileSync(join(dir, `${base}.png`), png.bytes);
			const made: MenuFile[] = [
				{ name: `${base}.pdf`, kind: "pdf", bytes: pdf.bytes.length, madeAt: at, pages: pdfPageCount(pdf.bytes) },
				{ name: `${base}.png`, kind: "png", bytes: png.bytes.length, madeAt: at },
			];
			store(o, { ...w, files: [...files.filter((f) => !made.some((m) => m.name === f.name)), ...made] });
			return view(o.id);
		},

		async open(orderId: string, name: string): Promise<void> {
			const o = orderOf(orderId);
			if (!FILE_RE.test(name) || !load(o).files.some((x) => x.name === name)) throw new MenuError("Rozi did not make this file.");
			const path = join(deps.dirFor(o.id), name);
			if (!existsSync(path) || !statSync(path).isFile()) throw new MenuError("The file is gone. Make it again.");
			await deps.openFile?.(path);
		},
	};
}

export type MenuService = ReturnType<typeof createMenuService>;
