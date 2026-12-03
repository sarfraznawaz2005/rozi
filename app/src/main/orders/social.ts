import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AiPosts, POST_ICONS, POST_SIZES, SocialPost, SocialWork, type PostLook, type SocialFile, type SocialView } from "@shared/ipc/social";
import type { Order } from "@shared/models";
import { refusalText, TRUTH_RULES } from "@shared/orders/rules";
import type { AiService } from "../ai/service";
import { describeIssues, extractJson, jsonInstructions, type Check } from "../ai/structured";
import type { createRepos } from "../db/repos";
import { icon } from "../docs/graphics";
import { escapeHtml, type PageInput } from "../render/page";
import type { PngOptions, Rendered } from "../render/render";
import { safeName } from "./cv";
import { amountsIn, hasLongNumber } from "./sales-kit";

/**
 * Shop social posts with Urdu captions (TASK-081). The owner gives the shop's details and one idea per
 * post with the shop's price. The AI writes the words on each post and the captions (rules adapted from
 * the bundled `social` skill: a clear first line, no AI tells, no engagement bait). Code, not the AI,
 * holds the rules that matter:
 * - A post may show only its own price, and only the percentages the owner wrote in the idea.
 * - No phone, account or IBAN numbers and no links in the AI text. The shop's phone goes on the post
 *   from the shop details, by code, and is never sent to the AI.
 * - The layout, the icon and the Urdu text are drawn by Chromium from an HTML template. No AI images.
 */

export class SocialError extends Error {}

type Repos = ReturnType<typeof createRepos>;
type SocialAi = Pick<AiService, "generateChecked" | "describeSlot">;

const e = escapeHtml;
const URDU = /[؀-ۿ]/;
/** Urdu text: runs of Latin letters and digits keep their own direction. Cut first, then escape each piece. */
export const ur = (s: string) =>
	s
		.split(/([A-Za-z0-9@+%][A-Za-z0-9@+%._:/ ,-]*[A-Za-z0-9%]|[A-Za-z0-9%])/)
		.map((x, i) => (i % 2 ? `<bdi dir="ltr">${e(x)}</bdi>` : e(x)))
		.join("");
const rs = (n: number) => `Rs ${n.toLocaleString("en")}`;
/** Urdu and Arabic digits become 0-9, so the number checks see them. */
const asciiDigits = (s: string) => s.replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0)).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
export const percentsIn = (s: string) => [...asciiDigits(s).matchAll(/(\d+(?:\.\d+)?)\s*(?:%|٪|percent\b|فیصد)/gi)].map((m) => Number(m[1]));
export const LINK = /https?:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|pk|net|org|shop|store)\b|[\w.+-]+@[\w-]+\.[\w.]+/i;

const TEXT_FIELDS = ["headline", "headlineUr", "line", "lineUr", "captionEn", "captionUr"] as const;
const FIELD_NAME: Record<(typeof TEXT_FIELDS)[number] | "hashtags", string> = {
	headline: "headline",
	headlineUr: "Urdu headline",
	line: "line",
	lineUr: "Urdu line",
	captionEn: "English caption",
	captionUr: "Urdu caption",
	hashtags: "hashtags",
};

type PostText = Pick<SocialPost, (typeof TEXT_FIELDS)[number] | "hashtags">;

/**
 * Number and link problems in one post's text. Used for the AI's repair rounds and, for text the owner
 * edited, as blockers before Make. Empty: fine.
 */
export function postProblems(p: PostText, idea: { topic: string; price: number | null }, n: number): string[] {
	const problems: string[] = [];
	const allowedPct = new Set(percentsIn(idea.topic));
	const fields: [string, string][] = [...TEXT_FIELDS.map((f) => [FIELD_NAME[f], p[f]] as [string, string]), [FIELD_NAME.hashtags, p.hashtags.join(" ")]];
	for (const [name, raw] of fields) {
		if (!raw) continue;
		const text = asciiDigits(raw);
		for (const a of amountsIn(text)) {
			if (idea.price === null) problems.push(`Post ${n} ${name} has ${rs(a)}, but this post has no price. Write no amount.`);
			else if (a !== idea.price) problems.push(`Post ${n} ${name} has ${rs(a)}, but its price is ${rs(idea.price)}.`);
		}
		for (const pct of percentsIn(text)) if (!allowedPct.has(pct)) problems.push(`Post ${n} ${name} has ${pct}%, but the post idea has no ${pct}% offer.`);
		if (hasLongNumber(text)) problems.push(`Post ${n} ${name} has a phone, account or IBAN number. Remove it: the shop's phone goes on the post by itself.`);
		if (LINK.test(raw)) problems.push(`Post ${n} ${name} has a link or an email. Remove it.`);
		if (raw.includes("—")) problems.push(`Post ${n} ${name} has an em dash. Use a full stop or a comma.`);
	}
	return problems;
}

/** Blockers stop Make. Checks are things the owner reads before sending the pack. */
export function socialProblems(w: SocialWork, written: boolean): { blockers: string[]; checks: string[] } {
	const blockers: string[] = [];
	const checks: string[] = [];
	if (!w.shopName.trim() && !w.shopNameUr.trim()) blockers.push("Enter the shop's name.");
	if (!w.posts.length) blockers.push("Add at least one post idea.");
	const refused = refusalText(w.posts.map((p) => p.topic).join("\n"));
	if (refused) blockers.push(refused);
	w.posts.forEach((p, i) => {
		const n = i + 1;
		if (!p.headline.trim() && !p.headlineUr.trim()) blockers.push(`Post ${n} has no headline. Click Write posts, or type one.`);
		blockers.push(...postProblems(p, p, n));
		if ((p.headline || p.captionEn) && (!URDU.test(p.headlineUr) || !URDU.test(p.captionUr))) checks.push(`Post ${n} has no Urdu headline or no Urdu caption.`);
	});
	if (w.posts.length) checks.push("Read every price and offer with the shop before you send the pack.");
	if (written) checks.push("The AI wrote the words. Read each Urdu caption once before you send it.");
	return { blockers, checks };
}

/* ---------- the post template ---------- */

const LOOKS: Record<PostLook, { bg: string; ink: string; soft: string; accent: string; onAccent: string; circle: string; band: string }> = {
	fresh: { bg: "#F3FAF5", ink: "#0F2E1F", soft: "#3F5F4E", accent: "#15803D", onAccent: "#FFFFFF", circle: "#DCFCE7", band: "linear-gradient(90deg,#15803D,#65A30D)" },
	warm: { bg: "#FFF7ED", ink: "#3B1A12", soft: "#6B4237", accent: "#B91C1C", onAccent: "#FFFFFF", circle: "#FEE2E2", band: "linear-gradient(90deg,#B91C1C,#EA580C)" },
	night: { bg: "#0F172A", ink: "#F8FAFC", soft: "#CBD5E1", accent: "#FBBF24", onAccent: "#0F172A", circle: "rgba(251,191,36,0.16)", band: "linear-gradient(90deg,#FBBF24,#F59E0B)" },
};

/** Bigger words for short text, so a short headline fills the post and a long one still fits. */
const fit = (text: string, sizes: [number, number][], last: number) => sizes.find(([max]) => text.length <= max)?.[1] ?? last;

/** One post as a page for the render engine: an English page with Urdu parts, at the pack's size. */
export function postPage(w: SocialWork, p: SocialPost): PageInput {
	const size = POST_SIZES[w.size];
	const L = LOOKS[w.look];
	const tall = w.size !== "square";
	const k = tall ? 1.12 : 1;
	const h1 = Math.round(fit(p.headline, [[14, 104], [24, 88], [36, 72]], 60) * k);
	const h1u = Math.round(fit(p.headlineUr, [[16, 66], [28, 56], [40, 48]], 42) * k);
	const iconName = (POST_ICONS as readonly string[]).includes(p.icon) ? p.icon : "tag";
	const footer = [w.phone.trim() ? `<span class="f">${icon("phone", { size: 34, color: L.accent })}<bdi dir="ltr">${e(w.phone.trim())}</bdi></span>` : "", w.area.trim() ? `<span class="f">${icon("map-pin", { size: 34, color: L.accent })}${e(w.area.trim())}</span>` : ""]
		.filter(Boolean)
		.join("");
	const css = `
html,body{background:${L.bg};color:${L.ink}}
.post{position:relative;width:${size.width}px;height:${size.height}px;display:flex;flex-direction:column;padding:${tall ? 96 : 70}px 76px ${tall ? 90 : 64}px;overflow:hidden}
.band{position:absolute;left:0;right:0;top:0;height:18px;background:${L.band}}
.dot{position:absolute;right:-160px;bottom:-160px;width:520px;height:520px;border-radius:50%;background:${L.circle}}
.top{display:flex;align-items:center;justify-content:space-between;gap:24px;position:relative}
.shop{font-weight:700;font-size:38px;letter-spacing:-0.01em}
.shop-ur{font-family:'Noto Nastaliq Urdu',serif;font-size:34px;line-height:1.9}
.mid{flex:1;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;gap:${tall ? 26 : 16}px;position:relative}
.ic{width:${tall ? 190 : 160}px;height:${tall ? 190 : 160}px;border-radius:50%;background:${L.circle};display:flex;align-items:center;justify-content:center;margin-bottom:${tall ? 18 : 6}px}
h1{font-weight:800;font-size:${h1}px;line-height:1.05;letter-spacing:-0.02em;margin:0}
.h1u{font-family:'Noto Nastaliq Urdu',serif;font-weight:700;font-size:${h1u}px;line-height:1.9;margin:0}
.line{font-size:${tall ? 38 : 34}px;line-height:1.35;color:${L.soft};max-width:880px;margin:0}
.line-ur{font-family:'Noto Nastaliq Urdu',serif;font-size:${tall ? 34 : 30}px;line-height:2;color:${L.soft};max-width:880px;margin:0}
.price{margin-top:${tall ? 22 : 10}px;background:${L.accent};color:${L.onAccent};font-weight:800;font-size:${tall ? 74 : 64}px;padding:10px 46px 14px;border-radius:999px;letter-spacing:-0.01em}
.foot{display:flex;justify-content:center;flex-wrap:wrap;gap:20px 56px;font-size:34px;font-weight:600;position:relative;padding-top:${tall ? 30 : 20}px;border-top:3px solid ${L.circle}}
.f{display:inline-flex;align-items:center;gap:14px}
`;
	const body = `<div class="post"><div class="band"></div><div class="dot"></div>
<div class="top"><span class="shop">${e(w.shopName)}</span>${w.shopNameUr.trim() ? `<span class="shop-ur" dir="rtl" lang="ur">${ur(w.shopNameUr)}</span>` : ""}</div>
<div class="mid">
<div class="ic">${icon(iconName, { size: tall ? 104 : 88, color: L.accent, strokeWidth: 1.75 })}</div>
${p.headline.trim() ? `<h1>${e(p.headline)}</h1>` : ""}
${p.headlineUr.trim() ? `<p class="h1u" dir="rtl" lang="ur">${ur(p.headlineUr)}</p>` : ""}
${p.line.trim() ? `<p class="line">${e(p.line)}</p>` : ""}
${p.lineUr.trim() ? `<p class="line-ur" dir="rtl" lang="ur">${ur(p.lineUr)}</p>` : ""}
${p.price ? `<div class="price">${rs(p.price)}</div>` : ""}
</div>
${footer ? `<div class="foot">${footer}</div>` : ""}
</div>`;
	return { lang: "en", title: p.headline || w.shopName || "Post", body, css, size: { kind: "px", width: size.width, height: size.height }, lineHeight: 1.3 };
}

/** All captions in one text file, for copy and paste. */
export function captionsText(w: SocialWork): string {
	const tags = (p: SocialPost) => p.hashtags.map((t) => `#${t}`).join(" ");
	const parts = w.posts.map((p, i) =>
		[`Post ${i + 1}: ${p.topic || p.headline}`, "", "English caption:", p.captionEn.trim(), ...(tags(p) ? [tags(p)] : []), "", "Urdu caption:", p.captionUr.trim(), ""].join("\r\n"),
	);
	return [`${w.shopName || w.shopNameUr} - social posts`, "", ...parts].join("\r\n");
}

/** "#Eid Sale" → "EidSale". Not letters, digits or _: dropped. */
const cleanTag = (t: string) => t.replace(/^#+/, "").replace(/\s+/g, "");

/* ---------- the service ---------- */

const SYSTEM = [
	"You write social media posts for a small shop in Pakistan. The posts go on Facebook, Instagram and WhatsApp Status.",
	"A Rozi owner makes the pack for the shop. The shop posts it by hand.",
	"Write for local customers, in plain, warm words. English, and Urdu in Urdu script (not Roman Urdu).",
	"Writing rules (from the social skill):",
	"- The first words must say what the customer gets. Fill a hook with a real fact from the post idea.",
	"- No AI tells: no 'It's not X, it's Y', no 'Say goodbye to', no 'Unlock', no 'next level', no em dashes.",
	"- No engagement bait ('Agree?', 'Tag a friend', 'Comment below'). At most 2 emoji in a caption, never as bullets.",
	"- Hashtags: 3 to 6, short, about the product and the city or area. No spaces.",
	"Truth rules (code checks these):",
	"- Use ONLY the price given for each post. A post with no price has no rupee amount at all.",
	"- Write a percentage only when the post idea has that same percentage.",
	"- Do not invent stock, deadlines or limits ('only 3 left', 'today only') unless the post idea says so.",
	"- No fake reviews, ratings, customer counts, awards, 'No. 1', 'best in the city' or guarantees.",
	"- No phone number, account number, IBAN, email or link. The shop's phone is added to the picture by itself.",
	"- To order, tell people to send a message on WhatsApp or to visit the shop.",
	"",
	TRUTH_RULES,
].join("\n");

const FILE_RE = /^(Post \d{1,2} - .+\.png|Captions - .+\.txt)$/;
type Saved = SocialWork & { files: SocialFile[] };

export function createSocialService(deps: {
	repos: Pick<Repos, "orders" | "serviceWork">;
	workChanged: (orderId: string) => void;
	ai: () => SocialAi;
	render: () => { png(i: PageInput, o?: PngOptions): Promise<Rendered> };
	dirFor: (orderId: string) => string;
	openFile?: (path: string) => Promise<void>;
	now?: () => Date;
}) {
	const now = () => deps.now?.() ?? new Date();
	const writing = new Set<string>();

	const orderOf = (orderId: string): Order => {
		const o = deps.repos.orders.get(orderId);
		if (!o) throw new SocialError("Order not found.");
		if (o.service !== "social-posts") throw new SocialError("This order is not a social posts order.");
		return o;
	};
	const openOrder = (orderId: string): Order => {
		const o = orderOf(orderId);
		if (o.status !== "open") throw new SocialError(o.status === "cancelled" ? "This order is cancelled." : "This order is already delivered. Its posts cannot change.");
		return o;
	};

	const load = (o: Order): Saved => {
		const raw = (deps.repos.serviceWork.get(o.id)?.data ?? {}) as Partial<Saved>;
		const base = { shopName: o.customerName };
		const parsed = SocialWork.safeParse({ ...base, ...raw });
		return { ...(parsed.success ? parsed.data : SocialWork.parse(base)), files: Array.isArray(raw.files) ? raw.files : [] };
	};
	const store = (o: Order, saved: Saved, meta?: { model: string; madeAt: string }) => {
		const data = saved as unknown as Record<string, unknown>;
		if (deps.repos.serviceWork.get(o.id)) deps.repos.serviceWork.update(o.id, { data, ...meta });
		else deps.repos.serviceWork.create({ id: o.id, service: "social-posts", data, madeAt: meta?.madeAt ?? null, model: meta?.model ?? null });
	};
	const view = (orderId: string): SocialView => {
		const o = orderOf(orderId);
		const row = deps.repos.serviceWork.get(o.id);
		const { files, ...work } = load(o);
		let dir: string | null = null;
		try {
			dir = deps.dirFor(o.id);
		} catch {
			dir = null;
		}
		return {
			orderId: o.id,
			work,
			...socialProblems(work, !!row?.madeAt),
			files: dir ? files.filter((x) => existsSync(join(dir, x.name))) : [],
			model: row?.model ?? null,
			madeAt: row?.madeAt ?? null,
		};
	};

	return {
		get: view,

		save(orderId: string, work: SocialWork): SocialView {
			const o = openOrder(orderId);
			const w = SocialWork.parse(work);
			store(o, { ...w, posts: w.posts.map((p) => ({ ...p, hashtags: p.hashtags.map(cleanTag) })), files: load(o).files });
			deps.workChanged(o.id);
			return view(o.id);
		},

		/** The AI writes the words and captions of every post. Topics, prices and the shop's details stay. */
		async write(orderId: string, signal?: AbortSignal): Promise<SocialView> {
			const o = openOrder(orderId);
			const saved = load(o);
			const ideas = saved.posts.filter((p) => p.topic.trim());
			if (!ideas.length || ideas.length !== saved.posts.length) throw new SocialError("Type an idea for every post first.");
			const refused = refusalText(ideas.map((p) => p.topic).join("\n"));
			if (refused) throw new SocialError(refused);
			if (writing.has(o.id)) throw new SocialError("Rozi is already writing these posts.");
			writing.add(o.id);
			try {
				const ai = deps.ai();
				const model = ai.describeSlot("main").modelId;
				const prompt = [
					`Shop: ${saved.shopName}${saved.shopNameUr ? ` (${saved.shopNameUr})` : ""}`,
					saved.area ? `Area: ${saved.area}` : "",
					saved.sells ? `The shop sells: ${saved.sells}` : "",
					o.request.trim() ? `What the shop asked for:\n${o.request.trim()}` : "",
					"",
					`Posts (${ideas.length}). Reply with one entry for each, in this order, with n = its number:`,
					...ideas.map((p, i) => `${i + 1}. Idea: ${p.topic}. ${p.price ? `Price: ${rs(p.price)} (the only amount allowed in this post).` : "No price: write no rupee amount."}`),
					"",
					"For each post write:",
					`- icon: the best match from: ${POST_ICONS.join(", ")}`,
					"- headline: English, at most 6 words. headlineUr: the same idea in Urdu, short.",
					"- line: one short English line with the main detail. lineUr: the same in Urdu.",
					"- captionEn: 2 to 4 short sentences for Facebook and Instagram. End with how to order.",
					"- captionUr: the same caption in Urdu.",
					"- hashtags: 3 to 6, without spaces.",
				]
					.filter((x, i, a) => x !== "" || a[i - 1] !== "")
					.join("\n");
				const check = (text: string): Check<AiPosts> => {
					let raw: unknown;
					try {
						raw = extractJson(text);
					} catch (err) {
						return { ok: false, problems: [(err as Error).message] };
					}
					const r = AiPosts.safeParse(raw);
					if (!r.success) return { ok: false, problems: describeIssues(r.error) };
					const problems: string[] = [];
					if (r.data.posts.length !== ideas.length) problems.push(`Write exactly ${ideas.length} posts, one for each idea.`);
					r.data.posts.forEach((p, i) => {
						const n = i + 1;
						if (p.n !== n) problems.push(`Entry ${n} must have n = ${n}.`);
						const idea = ideas[i];
						if (!idea) return;
						problems.push(...postProblems({ ...p, hashtags: p.hashtags.map(cleanTag) }, idea, n));
						if (!URDU.test(p.headlineUr) || !URDU.test(p.captionUr)) problems.push(`Post ${n}: write headlineUr and captionUr in Urdu script.`);
					});
					return problems.length ? { ok: false, problems } : { ok: true, value: r.data };
				};
				const r = await ai.generateChecked<AiPosts>(
					{
						system: `${SYSTEM}\n\n${jsonInstructions(AiPosts)}`,
						prompt,
						check: (reply) => check(reply.text),
						repair: (problems) => `Your reply has problems:\n${problems.map((p) => `- ${p}`).join("\n")}\n\nReply again with the complete, corrected JSON only.`,
						failure: (tries, problems) => `The AI could not write posts that follow the rules after ${tries} tries. First problem: ${problems[0] ?? "unknown"}`,
					},
					{ slot: "main", purpose: "social.write", customer: true, abortSignal: signal, maxOutputTokens: 8000 },
				);
				// The owner may have saved while the AI wrote: keep the newest topics, prices and shop details.
				const cur = load(o);
				const posts = cur.posts.map((p, i) => {
					const a = r.value.posts[i];
					if (!a || p.topic !== ideas[i]?.topic || p.price !== ideas[i]?.price) return p;
					const hashtags = a.hashtags.map(cleanTag).filter((t) => /^[\p{L}\p{N}_]{1,40}$/u.test(t));
					return { ...p, icon: a.icon, headline: a.headline, headlineUr: a.headlineUr, line: a.line, lineUr: a.lineUr, captionEn: a.captionEn, captionUr: a.captionUr, hashtags };
				});
				store(o, { ...cur, posts }, { model, madeAt: now().toISOString() });
				deps.workChanged(o.id);
				return view(o.id);
			} finally {
				writing.delete(o.id);
			}
		},

		/** One post as a PNG, from the saved work. */
		async preview(orderId: string, index: number): Promise<{ png: string; width: number; height: number }> {
			const { files: _, ...w } = load(orderOf(orderId));
			const p = w.posts[index];
			if (!p) throw new SocialError("This post does not exist.");
			const r = await deps.render().png(postPage(w, p));
			return { png: r.bytes.toString("base64"), width: r.width, height: r.height };
		},

		/** One PNG per post and a captions text file in the order's folder. */
		async make(orderId: string): Promise<SocialView> {
			const o = openOrder(orderId);
			const { files: _, ...w } = load(o);
			const { blockers } = socialProblems(w, false);
			if (blockers.length) throw new SocialError(blockers.join(" "));
			const dir = deps.dirFor(o.id);
			const shop = safeName(w.shopName || w.shopNameUr || o.customerName);
			const at = now().toISOString();
			const made: SocialFile[] = [];
			for (const [i, p] of w.posts.entries()) {
				const name = `Post ${i + 1} - ${shop}.png`;
				const r = await deps.render().png(postPage(w, p));
				writeFileSync(join(dir, name), r.bytes);
				made.push({ name, kind: "png", bytes: r.bytes.length, madeAt: at });
			}
			const txt = Buffer.from(`﻿${captionsText(w)}`, "utf8");
			const txtName = `Captions - ${shop}.txt`;
			writeFileSync(join(dir, txtName), txt);
			made.push({ name: txtName, kind: "txt", bytes: txt.length, madeAt: at });
			store(o, { ...w, files: made });
			return view(o.id);
		},

		async open(orderId: string, name: string): Promise<void> {
			const o = orderOf(orderId);
			if (!FILE_RE.test(name) || !load(o).files.some((x) => x.name === name)) throw new SocialError("Rozi did not make this file.");
			const path = join(deps.dirFor(o.id), name);
			if (!existsSync(path) || !statSync(path).isFile()) throw new SocialError("The file is gone. Make the pack again.");
			await deps.openFile?.(path);
		},
	};
}

export type SocialService = ReturnType<typeof createSocialService>;
