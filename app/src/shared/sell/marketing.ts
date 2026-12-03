import { z } from "zod";
import { NO_AI } from "../ideas/proposal";
import { BANNED, type ListingOut, numsIn, PROMISE, SOCIAL_PROOF } from "../listings/listing";

/**
 * The marketing kit (TASK-180, PLAN section 7b "Marketing kit"). One Creator call writes the words as JSON; code
 * checks every claim against the App Inspector's features (each claim names a feature and must share words with it),
 * and rejects numbers, reviews, fame and promises the facts do not show. Code builds the landing page from a fixed
 * template (no model HTML), the launch checklist and the support reply facts.
 */
const tag = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9 -]{1,29}$/);
export const MarketingOut = z.object({
	name: z.string().trim().min(3).max(100),
	summary: z.string().trim().min(10).max(160).describe("One line: what the buyer gets."),
	intro: z.string().trim().min(60).max(600).describe("Who it is for and what problem it solves. No feature that is not in the list."),
	claims: z.array(z.object({ text: z.string().trim().min(5).max(150), feature: z.number().int().min(1).max(15) })).min(2).max(8).describe("Each line says what ONE listed feature does; feature is its number."),
	tags: z.array(tag).min(1).max(5),
	priceIdeas: z.array(z.object({ amountUsd: z.number().min(1).max(500), why: z.string().trim().min(10).max(200) })).min(1).max(3),
	faq: z.array(z.object({ q: z.string().trim().min(5).max(120), a: z.string().trim().min(10).max(400) })).min(3).max(8),
	posts: z.object({ whatsappStatus: z.string().trim().min(10).max(200), linkedin: z.string().trim().min(50).max(1200), group: z.string().trim().min(20).max(400) }),
	screenshots: z.array(z.object({ what: z.string().trim().min(5).max(150), feature: z.number().int().min(1).max(15) })).min(2).max(8),
	page: z.object({ headline: z.string().trim().min(5).max(80), subhead: z.string().trim().min(10).max(200), cta: z.string().trim().min(3).max(40) }),
});
export type MarketingOut = z.infer<typeof MarketingOut>;

export interface MarketingFacts {
	name: string;
	summary: string | null;
	/** The Inspector's features whose cited files are still in the folder. Numbered from 1. */
	features: string[];
	version: string | null;
	refund: string | null;
}

const STOP = new Set(
	"that this with your from into each every them their they will also just more less than then when what which while where your yours have does done make makes made using uses used lets help helps easy easily quick quickly simple simply fast able allow allows keep keeps very much many most some only both other others like need needs want wants work works time times right everything anything nothing thing things".split(" "),
);
/** Content words, cut to 5 letters so "notes" and "note-taking" meet. */
export const wordsOf = (s: string) => [...new Set((s.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => !STOP.has(w)).map((w) => w.slice(0, 5)))];

const URLISH = /https?:|www\.|\b[a-z0-9-]+\.(com|net|org|io|dev|app|pk)\b/i;

export function checkMarketing(m: MarketingOut, f: MarketingFacts): { ok: boolean; problems: string[] } {
	const problems: string[] = [];
	const n = f.features.length;
	const featureWords = f.features.map((x) => new Set(wordsOf(`${x}`)));
	const cite = (where: string, text: string, feature: number) => {
		if (feature < 1 || feature > n) {
			problems.push(`${where} "${text}" names feature ${feature}, but there are only ${n} features. Use a number from the list.`);
			return;
		}
		const w = wordsOf(text);
		const hit = w.filter((x) => featureWords[feature - 1]!.has(x)).length;
		if (hit < Math.max(1, Math.ceil(w.length / 3))) problems.push(`${where} "${text}" does not match feature ${feature} ("${f.features[feature - 1]}"). Say only what that feature does, in its words.`);
	};
	m.claims.forEach((c) => cite("The claim", c.text, c.feature));
	m.screenshots.forEach((s) => cite("The screenshot", s.what, s.feature));
	const all = [m.name, m.summary, m.intro, ...m.claims.map((c) => c.text), ...m.tags, ...m.faq.flatMap((q) => [q.q, q.a]), m.posts.whatsappStatus, m.posts.linkedin, m.posts.group, ...m.screenshots.map((s) => s.what), m.page.headline, m.page.subhead, m.page.cta].join("\n");
	const known = numsIn([f.name, f.summary ?? "", ...f.features, f.version ?? "", f.refund === "30-days" ? "30" : f.refund === "14-days" ? "14" : ""].join("\n"));
	for (const x of numsIn(all)) if (!known.has(x)) problems.push(`The number ${x} is not in the app's facts. Do not add counts, results, sizes or prices to the text.`);
	if (/\$\s?\d|\b(usd|rs\.?|pkr)\s?\d/i.test(all)) problems.push("Leave prices out of the text. Put price ideas only in priceIdeas.");
	const proof = all.match(SOCIAL_PROOF);
	if (proof) problems.push(`"${proof[0]}" claims sales, reviews or fame that Rozi cannot show. Remove it.`);
	const promise = all.match(PROMISE);
	if (promise) problems.push(`"${promise[0]}" promises a result or money. Remove it.`);
	const banned = all.match(BANNED);
	if (banned) problems.push(`"${banned[0]}": Gumroad bans selling AI tools, chatbots and AI generation services.`);
	if (NO_AI.test(all)) problems.push("Do not say the app is made without AI or by a human only.");
	if (URLISH.test(all)) problems.push("No links or web addresses. Rozi adds the store link itself.");
	if (/\b(users?|downloads?|customers?|people)\b[^.]{0,20}\b(use|love|trust|bought|chose)\b/i.test(all)) problems.push("Do not say how many or which people use the app.");
	return { ok: problems.length === 0, problems: [...new Set(problems)] };
}

/** The store listing for TASK-181: the checked claims are the "what you get" lines. */
export function listingOf(m: MarketingOut): ListingOut {
	const description = [m.intro, "What it does:", ...m.claims.map((c) => `- ${c.text}`)].join("\n\n");
	return { name: m.name, summary: m.summary, description: description.length >= 150 ? description : `${description}\n\nSee the FAQ for install and refund details.`, whatYouGet: m.claims.map((c) => c.text), tags: m.tags };
}

/** HTML text escape: & < > " ' all become entities, so app text cannot open a tag or an attribute. */
export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** The landing page: one file, inline CSS only, a CSP that blocks every load, no script, no outside font or image. */
export function landingPage(m: MarketingOut, f: MarketingFacts): string {
	const css = `*{box-sizing:border-box}body{margin:0;font-family:"Segoe UI",system-ui,sans-serif;color:#1d2433;background:#f6f7fb;line-height:1.55}
main{max-width:760px;margin:0 auto;padding:48px 20px}header{padding:40px 28px;border-radius:18px;background:#1f3a5f;color:#fff}
h1{margin:0 0 10px;font-size:2.1rem;line-height:1.2}header p{margin:0;font-size:1.1rem;color:#dbe6f5}
section{margin-top:28px;padding:24px 28px;border-radius:14px;background:#fff;box-shadow:0 1px 3px rgba(20,30,60,.08)}
h2{margin:0 0 12px;font-size:1.25rem;color:#1f3a5f}ul{margin:0;padding-left:20px}li{margin:6px 0}
.cta{display:inline-block;margin-top:20px;padding:12px 22px;border-radius:10px;background:#f2a541;color:#1d2433;font-weight:700;text-decoration:none}
dt{font-weight:600;margin-top:12px}dd{margin:4px 0 0}footer{margin-top:28px;text-align:center;color:#6b7385;font-size:.9rem}`;
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(m.name)}</title>
<style>${css}</style>
</head>
<body>
<main>
<header>
<h1>${esc(m.page.headline)}</h1>
<p>${esc(m.page.subhead)}</p>
<a class="cta" href="#buy">${esc(m.page.cta)}</a>
</header>
<section><h2>What it is</h2><p>${esc(m.intro)}</p></section>
<section><h2>What it does</h2><ul>${m.claims.map((c) => `<li>${esc(c.text)}</li>`).join("")}</ul></section>
<section><h2>Questions</h2><dl>${m.faq.map((q) => `<dt>${esc(q.q)}</dt><dd>${esc(q.a)}</dd>`).join("")}</dl></section>
<section id="buy"><h2>Get ${esc(f.name)}</h2><p>[Put your store link here, for example your Gumroad product page.]</p></section>
<footer>${esc(f.name)}${f.version ? ` version ${esc(f.version)}` : ""}</footer>
</main>
</body>
</html>
`;
}

/** Every outside load an HTML text could make. The kit page must have none (TASK-180 criterion). */
export function outsideLoads(html: string): string[] {
	const found: string[] = [];
	// Escaped text has no "<", so only real tags and the style block can load anything.
	for (const t of html.match(/<[^>]*>/g) ?? []) {
		const m = /^<\s*(script|iframe|object|embed|img|link|source|video|audio|base|form|frame|svg|track)\b/i.exec(t);
		if (m) found.push(m[0]);
		for (const a of t.matchAll(/\b(src|srcset|action|formaction|poster|data|background|xlink:href)\s*=|\bhref\s*=\s*(?!["']?#)|url\(/gi)) found.push(a[0]);
	}
	for (const st of html.match(/<style\b[^>]*>[\s\S]*?<\/style>/gi) ?? []) for (const a of st.matchAll(/url\(|@import/gi)) found.push(a[0]);
	return found;
}

/** Code-written files: launch checklist and the facts the Support agent may use in replies. */
export function codeFiles(f: MarketingFacts): { launch: string; support: string } {
	const refund = f.refund === "30-days" ? "A full refund within 30 days of purchase." : f.refund === "14-days" ? "A full refund within 14 days of purchase." : f.refund === "case-by-case" ? "Each refund request is looked at one by one." : "[Your refund rule]";
	return {
		launch: `# Launch checklist for ${f.name}\n\nDo these yourself, in order. Rozi posts nothing and sends nothing.\n\n- [ ] Read every file in this kit. Change anything that is not true.\n- [ ] Take the screenshots in SCREENSHOTS.md.\n- [ ] Pick your price from PRICES.md.\n- [ ] Approve this kit on the Sell My App page; then make the store draft there.\n- [ ] Read the store draft on Gumroad, add the screenshots and the product file, then approve going live.\n- [ ] Put the store link in LANDING.html if you use the page.\n- [ ] Post once on WhatsApp Status, once on LinkedIn, and once in a group only if its rules allow it (POSTS.md). No spam.\n- [ ] Answer buyer questions with SUPPORT-FACTS.md.\n`,
		support: `# Support reply facts for ${f.name}\n\nThe Support agent may use only these facts. Code wrote them from the app's checked features and your answers.\n\n- Name: ${f.name}${f.version ? `, version ${f.version}` : ""}\n- What it does:\n${f.features.map((x) => `  - ${x}`).join("\n")}\n- Refund rule: ${refund}\n- Install: see INSTALL.md in the app.\n- Contact: [your support email or link]\n\nDo not promise features that are not in this list.\n`,
	};
}
