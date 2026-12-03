import { z } from "zod";
import { NO_AI } from "../ideas/proposal";
import type { PlanOut } from "../ideas/plan";

/**
 * Store listings (TASK-141 Creator, TASK-142 Gumroad). The Creator writes the text; code checks it against the
 * approved plan and Gumroad's rules, and code sets the price from the plan. Nothing here talks to Gumroad.
 */

export const ListingOut = z.object({
	name: z.string().trim().min(5).max(100).describe("Product name, plain, no emoji, no ALL CAPS."),
	summary: z.string().trim().min(10).max(160).describe("One line under the name: what the buyer gets."),
	description: z.string().trim().min(150).max(5000).describe("The sales text: problem, what is inside, who it is for, how to use it. Plain paragraphs separated by a blank line."),
	whatYouGet: z.array(z.string().trim().min(3).max(150)).min(2).max(8).describe("Short bullet lines: what is inside the download."),
	tags: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9 -]{1,29}$/)).min(1).max(5),
});
export type ListingOut = z.infer<typeof ListingOut>;

export const SOCIAL_PROOF =
	/\b(?:best[- ]?sell(?:er|ing)|trusted\s+by|testimonials?|reviews?|rated|five[- ]star|5[- ]star|customers?\s+(?:love|say)|loved\s+by|sold\s+out|thousands\s+of|hundreds\s+of|number\s+one|award[- ]?winning|as\s+seen\s+(?:on|in)|top[- ]rated)\b|#\s?1\b/i;
export const PROMISE = /\b(?:guarantee[ds]?|make\s+money|passive\s+income|get\s+rich|earn\s+\$|risk[- ]free|overnight)\b/i;
/** Gumroad Prohibited item 2 (AI services) and item 45 (PLR). */
export const BANNED =
	/\b(?:chat\s?bots?|ai\s+(?:tools?|assistants?|generators?|services?|writers?|agents?|bots?)|gpt\b|prompt\s+packs?|private\s+label(?:\s+rights)?|plr|resell(?:ing)?\s+rights|master\s+resell|mrr)\b/i;
const NUM = /\d+(?:[.,]\d+)*/g;
export const numsIn = (s: string) => new Set((s.replace(/,(?=\d{3}\b)/g, "").match(NUM) ?? []).map((x) => Number(x.replace(/,/g, ""))));

export const priceCents = (plan: Pick<PlanOut, "price">) => Math.round(plan.price.amountUsd * 100);

export interface ListingCheck {
	ok: boolean;
	problems: string[];
}

/** The plan parts the Creator gets in its prompt. The only plan text that may back a number in the listing. */
export const creatorPlanView = (plan: PlanOut) => ({ summary: plan.summary, buyer: plan.buyer, offer: plan.offer, steps: plan.steps.map((s) => `${s.title} (done when: ${s.done})`) });

/** Numbers must come from `creatorPlanView(plan)` or the idea text, never from hours, kill rules or other plan fields. */
export function checkListing(l: ListingOut, plan: PlanOut, ideaText: string): ListingCheck {
	const problems = textProblems([l.name, l.summary, l.description, ...l.whatYouGet, ...l.tags].join("\n"), plan, ideaText);
	if (/[A-Z]{6,}/.test(l.name)) problems.push("Do not write the name in capital letters.");
	return { ok: problems.length === 0, problems: [...new Set(problems)] };
}

/** The word checks shared by listings and free items (TASK-141, TASK-148). */
export function textProblems(all: string, plan: PlanOut, ideaText: string): string[] {
	const problems: string[] = [];
	const v = creatorPlanView(plan);
	const source = [v.summary, v.buyer, v.offer, ...v.steps, ideaText].join("\n");
	const known = numsIn(source);
	for (const x of numsIn(all)) if (!known.has(x)) problems.push(`The number ${x} is not in the approved plan. Do not add counts, results or prices the plan does not give.`);
	for (const m of all.matchAll(/\$\s?(\d+(?:\.\d+)?)/g)) {
		if (Number(m[1]) !== plan.price.amountUsd) problems.push(`The price "${m[0]}" differs from the plan price ($${plan.price.amountUsd}). Rozi sets the price; leave prices out of the text.`);
	}
	const proof = all.match(SOCIAL_PROOF);
	if (proof) problems.push(`"${proof[0]}" claims sales, reviews or fame that Rozi cannot show. Remove it.`);
	const promise = all.match(PROMISE);
	if (promise) problems.push(`"${promise[0]}" promises a result or money. Remove it.`);
	const banned = all.match(BANNED);
	if (banned) problems.push(`"${banned[0]}": Gumroad bans selling AI tools, chatbots, AI generation services and private label (PLR) products.`);
	if (NO_AI.test(all)) problems.push("Do not say the product is made without AI or by a human only.");
	return problems;
}

/**
 * The free item (TASK-148): a few useful lines the owner shares under their own name, with share texts.
 * Code adds the product line (name, price, link) and draws the picture; the model writes only the words.
 */
export const FreeItemOut = z.object({
	title: z.string().trim().min(5).max(70).describe("The picture's heading: what the reader learns or gets."),
	tips: z.array(z.string().trim().min(10).max(140)).min(3).max(5).describe("Useful lines a reader can use today, without buying anything."),
	statusText: z.string().trim().min(10).max(200).describe("WhatsApp Status caption, one or two lines."),
	contactMessage: z.string().trim().min(20).max(300).describe("A short personal message to one person who would want this."),
	groupPost: z.string().trim().min(20).max(400).describe("A short post for a group whose rules allow sharing."),
});
export type FreeItemOut = z.infer<typeof FreeItemOut>;

const LINKISH = /\bhttps?:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|net|org|io|pk|co|me|app|link|ly)\b|wa\.me|@[a-z0-9_.-]+\.[a-z]/i;
const PHONE = /(?:\+?\d[\d\s-]{8,}\d)/;
const SALES = /\b(?:buy|order\s+now|discount|sale|offer\s+ends|limited|hurry|only\s+today|price|cheap|deal|dm\s+(?:me|us)|inbox\s+(?:me|us))\b|\$|\brs\.?\s?\d|\bpkr\b/i;
const CHAIN = /\bforward\b|\bshare\s+(?:this\s+)?with\s+(?:all|everyone|every)|\bsend\s+(?:this\s+)?to\s+(?:all|everyone|\d+)|\ball\s+your\s+(?:groups|contacts|friends)|\bgo\s+viral|\bchain\b/i;

export function checkFreeItem(f: FreeItemOut, plan: PlanOut, ideaText: string): ListingCheck {
	const all = [f.title, ...f.tips, f.statusText, f.contactMessage, f.groupPost].join("\n");
	const problems = textProblems(all, plan, ideaText);
	if (LINKISH.test(all)) problems.push("No links, web addresses or emails in the text. Rozi adds the product link itself.");
	if (PHONE.test(all)) problems.push("No phone numbers in the text.");
	const sale = all.match(SALES);
	if (sale) problems.push(`"${sale[0]}" is selling words or a price. The free item gives help; Rozi adds one product line itself.`);
	const chain = all.match(CHAIN);
	if (chain) problems.push(`"${chain[0]}" asks people to spread it. No chain messages: the owner shares it once, by hand.`);
	return { ok: problems.length === 0, problems: [...new Set(problems)] };
}

/** A link Rozi may print on the free item: an https Gumroad page of a LIVE listing. Else null ("no buy link yet"). */
export function shareLink(status: string, url: string | null): string | null {
	if (status !== "live" || !url) return null;
	return /^https:\/\/([a-z0-9-]+\.)*(gumroad\.com|gum\.co)\/[^\s<>"']*$/i.test(url) ? url : null;
}

/** True when the plan or idea text itself is a product Gumroad bans. Checked before any model call. */
export function bannedOnGumroad(text: string): string | null {
	const m = text.match(BANNED);
	return m ? `"${m[0]}": Gumroad bans selling AI tools, chatbots, AI generation services and private label (PLR) products.` : null;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The listing as Gumroad's description HTML: escaped paragraphs and the "what you get" list. */
export function descriptionHtml(l: ListingOut): string {
	const paras = l.description
		.split(/\n\s*\n/)
		.map((p) => p.trim())
		.filter(Boolean)
		.map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`);
	return `${paras.join("")}<p><strong>What you get</strong></p><ul>${l.whatYouGet.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`;
}
