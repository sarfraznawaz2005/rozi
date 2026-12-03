import { z } from "zod";
import { normalizeText } from "../ways/policy";

/**
 * Evidence store (TASK-133, PLAN "Idea scoring"). Each item keeps a quote, its address, the time, the author (as a
 * salted hash, never the name) and a snapshot of the text the agent saw. Code confirms the quote is in the snapshot:
 * a made-up quote is rejected. The agent sends only a ref and a quote; code adds the address, time and author.
 */

export const SOURCE_KINDS = ["hn", "github", "arxiv", "jobs", "web", "owner_paste"] as const;
export const SourceKind = z.enum(SOURCE_KINDS);
export type SourceKind = z.infer<typeof SourceKind>;
export const SOURCE_LABEL: Record<SourceKind, string> = { hn: "Hacker News", github: "GitHub", arxiv: "arXiv", jobs: "Job board", web: "Web page", owner_paste: "Owner paste" };

export const PASTE_FROM = ["reddit", "indiehackers", "facebook", "whatsapp", "other"] as const;
export const PasteFrom = z.enum(PASTE_FROM);
export type PasteFrom = z.infer<typeof PasteFrom>;
export const PASTE_FROM_LABEL: Record<PasteFrom, string> = { reddit: "Reddit", indiehackers: "Indie Hackers", facebook: "Facebook group", whatsapp: "WhatsApp group", other: "Somewhere else" };

export const MIN_QUOTE = 20;
export const MAX_QUOTE = 600;
export const MAX_SNAPSHOT = 60_000;

/**
 * Sites no Rozi agent reads (PLAN "Demand sources" and TASK-007): their terms forbid it, they need a paid key, or the
 * owner has not given permission. Search results link to them, so web_read refuses them in code.
 */
export const BANNED_SITES: readonly { host: string; why: string }[] = [
	{ host: "reddit.com", why: "Reddit's terms forbid automated reading. Ask the owner to paste the posts." },
	{ host: "redd.it", why: "Reddit's terms forbid automated reading. Ask the owner to paste the posts." },
	{ host: "youtube.com", why: "YouTube is not a Rozi source." },
	{ host: "youtu.be", why: "YouTube is not a Rozi source." },
	{ host: "polymarket.com", why: "Polymarket is not a Rozi source." },
	{ host: "x.com", why: "X needs a paid key." },
	{ host: "twitter.com", why: "X needs a paid key." },
	{ host: "g2.com", why: "G2 is not a Rozi source." },
	{ host: "capterra.com", why: "Capterra is not a Rozi source." },
	{ host: "producthunt.com", why: "Product Hunt needs the owner's permission first." },
	{ host: "stackexchange.com", why: "Stack Exchange needs the owner's permission first." },
	{ host: "stackoverflow.com", why: "Stack Exchange needs the owner's permission first." },
	{ host: "apps.apple.com", why: "App store terms forbid reading reviews by software." },
	{ host: "play.google.com", why: "App store reviews are not a Rozi source." },
	{ host: "suggestqueries.google.com", why: "Google Autocomplete is not a Rozi source." },
];

/** Why a site is banned, or null. Subdomains count ("old.reddit.com"). */
export function bannedSite(url: string): string | null {
	let h: string;
	try {
		h = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
	} catch {
		return null;
	}
	return BANNED_SITES.find((b) => h === b.host || h.endsWith(`.${b.host}`))?.why ?? null;
}

/** Does the snapshot hold the quote (spaces, case, Markdown marks and escapes do not matter)? */
export function quoteInSnapshot(quote: string, snapshot: string): { ok: boolean; why: string | null } {
	const q = normalizeText(quote);
	if (q.length < MIN_QUOTE) return { ok: false, why: `The quote is too short (${MIN_QUOTE} characters at least).` };
	if (quote.length > MAX_QUOTE) return { ok: false, why: `The quote is too long (${MAX_QUOTE} characters at most).` };
	if (!normalizeText(snapshot).includes(q)) return { ok: false, why: "These words are not in the source." };
	return { ok: true, why: null };
}

/** HTML from an API (HN comments, GitHub bodies) to plain text: tags out, entities decoded. */
export function htmlToText(s: string): string {
	return s
		.replace(/<p>/gi, "\n\n")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<[^>]+>/g, "")
		.replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
		.replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.trim();
}

/** One search hit as the agent sees it. `ref` is how it cites the hit. */
export const SourceHit = z.object({
	ref: z.string(),
	title: z.string(),
	text: z.string(),
	url: z.string(),
	date: z.string(),
	/** Engagement: points, comments, reactions. */
	score: z.number().nullable(),
	comments: z.number().nullable(),
});
export type SourceHit = z.infer<typeof SourceHit>;

export const DemandCite = z.object({
	ref: z.string().min(1).max(2100).describe("The ref of a search hit or paste, or the address of a page you read with web_read in this task."),
	quote: z.string().min(1).max(MAX_QUOTE).describe("Exact words copied from that hit, paste or page (20 to 600 characters)."),
});
export type DemandCite = z.infer<typeof DemandCite>;

export const DemandSubmit = z.object({
	title: z.string().trim().min(5).max(120).describe("What people want, in a few words."),
	need: z.string().trim().min(10).max(600).describe("The problem or ask, in plain words."),
	who: z.string().trim().min(2).max(200).describe("Who asks (a role or group, never a person's name)."),
	payHint: z.enum(["none", "maybe", "yes"]).describe("Do the quotes show people would pay? yes only with a quote about paying or price."),
	needsAiImages: z.boolean().describe("Would meeting this need take AI-made images?"),
	evidence: z.array(DemandCite).min(1).max(10),
});
export type DemandSubmit = z.infer<typeof DemandSubmit>;

export const EvidenceView = z.object({
	id: z.string(),
	quote: z.string(),
	ok: z.boolean(),
	kind: SourceKind,
	url: z.string().nullable(),
	title: z.string().nullable(),
	authorHash: z.string().nullable(),
	publishedAt: z.string().nullable(),
	capturedAt: z.string(),
});
export type EvidenceView = z.infer<typeof EvidenceView>;

export const DemandItemView = z.object({
	id: z.string(),
	title: z.string(),
	need: z.string(),
	who: z.string(),
	payHint: z.enum(["none", "maybe", "yes"]),
	createdAt: z.string(),
	by: z.string(),
	/** Different authors and source kinds among the kept quotes (Idea Judge needs 5 and 2). */
	authors: z.number(),
	sources: z.number(),
	evidence: z.array(EvidenceView),
});
export type DemandItemView = z.infer<typeof DemandItemView>;

export const PasteView = z.object({
	id: z.string(),
	from: PasteFrom,
	url: z.string().nullable(),
	text: z.string(),
	capturedAt: z.string(),
	warnings: z.array(z.string()),
});
export type PasteView = z.infer<typeof PasteView>;
