import { z } from "zod";
import { AiPolicy, PayoutMethod } from "./catalog";
import { RuleFacts } from "./recheck";

/**
 * Policy Checker and Market Finder findings (TASK-128, TASK-129). The agent only proposes: code keeps a fact only
 * when a quote for it is found in a page the same run read (web_read). Search snippets are never evidence. A fact
 * with no checked quote becomes unknown. The model never names the way it checks (that comes from the saved task).
 */

export const EVIDENCE_ABOUT = ["country", "payout", "ai", "bot", "cost", "terms"] as const;
export const EvidenceAbout = z.enum(EVIDENCE_ABOUT);
export type EvidenceAbout = z.infer<typeof EvidenceAbout>;

export const EvidenceIn = z.object({
	url: z.string().min(8).max(2000).describe("The address of a page you read with web_read in this task."),
	quote: z.string().min(1).max(500).describe("Exact words copied from that page (20 to 500 characters)."),
	about: EvidenceAbout.describe("What the quote shows: country (pays your country), payout (minimum, days, methods), ai (AI rule), bot (automation rule), cost (fees to start), terms (other)."),
});
export type EvidenceIn = z.infer<typeof EvidenceIn>;

export const PolicySubmit = z.object({
	website: z.string().min(8).max(300).describe("The site's home address, https://..."),
	facts: RuleFacts.omit({ notes: true }),
	/** Empty: the agent found nothing. The check is still stored (every fact then stays unknown). */
	evidence: z.array(EvidenceIn).max(10),
	summary: z.string().min(1).max(600).describe("Two or three plain sentences for the owner."),
});
export type PolicySubmit = z.infer<typeof PolicySubmit>;

export const WaySubmit = z.object({
	name: z.string().trim().min(2).max(80),
	website: z.string().min(8).max(300),
	summary: z.string().trim().min(10).max(400).describe("What the work is and how the money comes."),
	agentDoes: z.string().trim().min(5).max(300),
	ownerDoes: z.string().trim().min(5).max(300),
	methods: z.array(PayoutMethod).max(3).describe("Payout methods the site pays to: localBank, mobileWallet, payoneer."),
	needsAiImages: z.boolean(),
	facts: RuleFacts.omit({ notes: true }),
	evidence: z.array(EvidenceIn).min(1).max(10),
});
export type WaySubmit = z.infer<typeof WaySubmit>;

/** Code's verdict on one quote. */
export const EvidenceChecked = EvidenceIn.extend({ ok: z.boolean(), why: z.string().nullable() });
export type EvidenceChecked = z.infer<typeof EvidenceChecked>;

export const MIN_QUOTE = 20;

/** Lower case, one space, no Markdown marks: a quote from the Markdown the agent saw still matches. */
export function normalizeText(s: string): string {
	return s
		.toLowerCase()
		// turndown escapes Markdown signs in page text ("1\.", "snake\_case", "\[x\]"): the agent may copy them or not.
		.replace(/\\([\\`*_{}[\]()#+\-.!>|~])/g, "$1")
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/[*_`#>|~]/g, " ")
		.replace(/[‘’]/g, "'")
		.replace(/[“”]/g, '"')
		.replace(/\s+/g, " ")
		.trim();
}

export function countryName(code: string): string {
	try {
		return new Intl.DisplayNames(["en"], { type: "region" }).of(code.toUpperCase()) ?? code;
	} catch {
		return code;
	}
}

const sameUrl = (a: string, b: string) => {
	try {
		const x = new URL(a);
		const y = new URL(b);
		x.hash = "";
		y.hash = "";
		return x.href.replace(/\/$/, "") === y.href.replace(/\/$/, "");
	} catch {
		return false;
	}
};

/**
 * Checks each quote against the pages this run read. `reads`: url (asked and final) -> the page text the agent got.
 * A country quote must name the country.
 */
export function checkEvidence(items: EvidenceIn[], reads: { url: string; text: string }[], country: string): EvidenceChecked[] {
	const name = countryName(country).toLowerCase();
	return items.map((e) => {
		const q = normalizeText(e.quote);
		const page = reads.find((r) => sameUrl(r.url, e.url));
		let why: string | null = null;
		if (!page) why = "That page was not read with web_read in this task.";
		else if (q.length < MIN_QUOTE) why = `The quote is too short (${MIN_QUOTE} characters at least).`;
		else if (!normalizeText(page.text).includes(q)) why = "These words are not on that page.";
		else if (e.about === "country" && !q.includes(name)) why = `A country quote must name ${countryName(country)}.`;
		else if (e.about === "ai" && !AI_WORDS.test(q)) why = "An AI rule quote must be about AI.";
		else if (e.about === "bot" && !BOT_WORDS.test(q)) why = "A bot rule quote must be about bots or automation.";
		return { ...e, ok: why === null, why };
	});
}

/** An "ai" quote must be about AI; a "bot" quote must be about bots or automation. */
const AI_WORDS = /\b(?:ai|a\.i\.|artificial intelligence|chatgpt|gpt|generative|machine[- ]generated|llms?|language models?)\b/i;
const BOT_WORDS = /\b(?:bots?|automat\w*|scrap\w*|crawl\w*|scripts?|robots?|api)\b/i;

/** Which kind of quote can show each fact. AI and bot rules need their own kind of quote, never a general one. */
const SUPPORT: Record<keyof Omit<RuleFacts, "notes">, EvidenceAbout[]> = {
	paysCountry: ["country"],
	aiRule: ["ai"],
	botRule: ["bot"],
	payoutMinimumUsd: ["payout"],
	payoutDaysWorst: ["payout"],
	upfrontCostUsd: ["cost", "terms"],
};

/**
 * The facts code keeps: a fact stays only with a checked quote of the right kind; a number also has to appear in
 * one of those quotes. Everything else becomes unknown (or null).
 */
export function trustedFacts(facts: Omit<RuleFacts, "notes">, ev: EvidenceChecked[]): RuleFacts {
	const ok = ev.filter((e) => e.ok);
	const has = (f: keyof typeof SUPPORT) => ok.some((e) => SUPPORT[f].includes(e.about));
	const numIn = (f: keyof typeof SUPPORT, n: number | null) => (n === null ? null : ok.some((e) => SUPPORT[f].includes(e.about) && new RegExp(`(?<![\\d.])${String(n).replace(".", "\\.")}(?![\\d])`).test(e.quote.replace(/,/g, ""))) ? n : n === 0 && has(f) ? 0 : null);
	return {
		paysCountry: facts.paysCountry !== "unknown" && has("paysCountry") ? facts.paysCountry : "unknown",
		aiRule: facts.aiRule !== "unknown" && has("aiRule") ? facts.aiRule : "unknown",
		botRule: facts.botRule !== "unknown" && has("botRule") ? facts.botRule : "unknown",
		payoutMinimumUsd: numIn("payoutMinimumUsd", facts.payoutMinimumUsd),
		payoutDaysWorst: numIn("payoutDaysWorst", facts.payoutDaysWorst),
		upfrontCostUsd: numIn("upfrontCostUsd", facts.upfrontCostUsd),
		notes: ok.slice(0, 10).map((e) => e.quote.slice(0, 300)),
	};
}

/** The registrable part of a host, roughly ("www.shop.example.com" -> "example.com"; "a.co.uk" kept whole). */
export function siteDomain(url: string): string | null {
	try {
		const u = new URL(url);
		const h = u.hostname.toLowerCase().replace(/^www\./, "");
		const parts = h.split(".");
		// An IP address is its own site; with a port, each port is one.
		if (/^\d+$/.test(parts.at(-1)!) || h.startsWith("[")) return u.port ? `${h}:${u.port}` : h;
		if (parts.length <= 2) return h;
		const two = parts.slice(-2).join(".");
		return /^(?:co|com|org|net|gov|edu|ac)\.[a-z]{2}$/.test(two) ? parts.slice(-3).join(".") : two;
	} catch {
		return null;
	}
}

export const PolicyCheckView = z.object({
	id: z.string(),
	kind: z.enum(["check", "found"]),
	at: z.string(),
	outcome: z.string(),
	summary: z.string(),
	by: z.string(),
	found: RuleFacts,
	evidence: z.array(EvidenceChecked),
});
export type PolicyCheckView = z.infer<typeof PolicyCheckView>;

export { AiPolicy };
