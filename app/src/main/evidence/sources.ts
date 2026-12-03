import { htmlToText, type SourceHit } from "@shared/evidence/evidence";
import type { Snapshot } from "./store";

/**
 * Demand source tools (TASK-130, terms in PLAN "Demand sources", TASK-007). Hacker News search (Algolia) and GitHub
 * issue search, through Rozi's own code: rate limits are kept in main, every hit is dated, and hits outside the date
 * window are dropped. arXiv and job boards are read with web_read (the public-pulse skill); main keeps the arXiv gap.
 */

export class SourceError extends Error {}

/** Per host: the smallest gap between two calls, and calls a day. */
export const LIMITS = {
	hn: { gapMs: 1_000, perDay: 200 },
	github: { gapMs: 6_500, perDay: 60 },
	arxiv: { gapMs: 3_000, perDay: 100 },
} as const;
export type LimitKey = keyof typeof LIMITS;

/** Waits for the host's gap; refuses past the day's limit. One call at a time per host (arXiv: one connection). */
/** Where the day's counts are kept, so a restart does not reset them. */
export interface LimitStore {
	load(): { day: string; counts: Partial<Record<LimitKey, number>> } | undefined;
	save(v: { day: string; counts: Partial<Record<LimitKey, number>> }): void;
}

export function createLimiter(deps: { now?: () => number; sleep?: (ms: number) => Promise<void>; limits?: Record<LimitKey, { gapMs: number; perDay: number }>; store?: LimitStore } = {}) {
	const now = deps.now ?? Date.now;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const limits = deps.limits ?? LIMITS;
	const state = new Map<LimitKey, { last: number; day: string; count: number; chain: Promise<void> }>();
	const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);
	// Read on first use, not at start (the database may not be open yet).
	let loaded = false;
	let savedV: ReturnType<LimitStore["load"]>;
	const saved = () => {
		if (!loaded) {
			loaded = true;
			savedV = deps.store?.load();
		}
		return savedV;
	};
	const persist = () => {
		if (!deps.store) return;
		const day = dayOf(now());
		deps.store.save({ day, counts: Object.fromEntries([...state].filter(([, v]) => v.day === day).map(([k, v]) => [k, v.count])) });
	};
	return {
		async take(key: LimitKey): Promise<void> {
			const s = state.get(key) ?? { last: 0, day: dayOf(now()), count: saved()?.day === dayOf(now()) ? (saved()!.counts[key] ?? 0) : 0, chain: Promise.resolve() };
			state.set(key, s);
			const turn = s.chain.then(async () => {
				if (dayOf(now()) !== s.day) {
					s.day = dayOf(now());
					s.count = 0;
				}
				if (s.count >= limits[key].perDay) throw new SourceError(`Rozi made ${limits[key].perDay} calls to ${key} today, its day limit. Try tomorrow.`);
				const wait = s.last + limits[key].gapMs - now();
				if (wait > 0) await sleep(wait);
				s.last = now();
				s.count++;
				persist();
			});
			// The next caller waits for this one, even if this one fails.
			s.chain = turn.catch(() => undefined);
			return turn;
		},
		used: (key: LimitKey) => state.get(key)?.count ?? 0,
	};
}
export type Limiter = ReturnType<typeof createLimiter>;

/** Which limit a URL falls under (web_read to these hosts goes through the same limiter). */
export function limitFor(url: string): LimitKey | null {
	try {
		const h = new URL(url).hostname.toLowerCase();
		if (h === "hn.algolia.com") return "hn";
		if (h === "api.github.com") return "github";
		if (h === "export.arxiv.org") return "arxiv";
	} catch {
		/* not a URL */
	}
	return null;
}

export type Get = (url: string, headers: Record<string, string>) => Promise<{ status: number; body: string }>;

const DAY = 86_400_000;
/** Characters of each hit the agent sees (the whole text stays in the snapshot). Small: every step resends them. */
const HIT_TEXT = 700;
const cutText = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}...` : s);

export interface SearchOut {
	hits: SourceHit[];
	snapshots: Map<string, Snapshot>;
	dropped: number;
}

export function createSources(deps: { get: Get; limiter: Limiter; now?: () => number; bases?: { hn?: string; github?: string } }) {
	const now = deps.now ?? Date.now;
	const hnBase = deps.bases?.hn ?? "https://hn.algolia.com";
	const ghBase = deps.bases?.github ?? "https://api.github.com";
	const call = async (key: LimitKey, url: string, headers: Record<string, string> = {}) => {
		await deps.limiter.take(key);
		const r = await deps.get(url, headers);
		if (r.status === 403 || r.status === 429) throw new SourceError(`${key === "hn" ? "Hacker News" : "GitHub"} refused: too many requests (${r.status}). Rozi stops for now; do not retry.`);
		if (r.status >= 400) throw new SourceError(`${key === "hn" ? "Hacker News" : "GitHub"} answered ${r.status}.`);
		try {
			return JSON.parse(r.body) as Record<string, unknown>;
		} catch {
			throw new SourceError("The answer was not JSON.");
		}
	};
	const inWindow = (iso: string, days: number) => {
		const t = Date.parse(iso);
		return Number.isFinite(t) && t >= now() - days * DAY && t <= now() + DAY;
	};

	return {
		/** Hacker News stories or comments from the last `days` days, newest first. */
		async hn(i: { query: string; days: number; kind: "story" | "comment"; max: number }): Promise<SearchOut> {
			const since = Math.floor((now() - i.days * DAY) / 1000);
			const u = new URL("/api/v1/search_by_date", hnBase);
			u.searchParams.set("query", i.query);
			u.searchParams.set("tags", i.kind);
			u.searchParams.set("numericFilters", `created_at_i>${since}`);
			u.searchParams.set("hitsPerPage", String(i.max));
			const j = await call("hn", u.href);
			const out: SearchOut = { hits: [], snapshots: new Map(), dropped: 0 };
			for (const h of (j.hits as Record<string, unknown>[] | undefined) ?? []) {
				const date = String(h.created_at ?? "");
				const id = String(h.objectID ?? "");
				if (!id || !inWindow(date, i.days)) {
					out.dropped++;
					continue;
				}
				const title = String(h.title ?? h.story_title ?? "");
				const body = htmlToText(String(h.comment_text ?? h.story_text ?? ""));
				const text = [title, body].filter(Boolean).join("\n\n");
				const ref = `hn:${id}`;
				const url = `https://news.ycombinator.com/item?id=${encodeURIComponent(id)}`;
				out.hits.push({ ref, title, text: cutText(body || title, HIT_TEXT), url, date, score: typeof h.points === "number" ? h.points : null, comments: typeof h.num_comments === "number" ? h.num_comments : null });
				out.snapshots.set(ref, { kind: "hn", url, title: title || null, author: h.author ? String(h.author) : null, publishedAt: date, text });
			}
			return out;
		},

		/** GitHub issues and pull requests matching the words, opened in the last `days` days, most reactions first. */
		async github(i: { query: string; days: number; max: number }): Promise<SearchOut> {
			const since = new Date(now() - i.days * DAY).toISOString().slice(0, 10);
			const words = i.query.replace(/"/g, "").trim();
			const u = new URL("/search/issues", ghBase);
			u.searchParams.set("q", `"${words}" created:>${since}`);
			u.searchParams.set("sort", "reactions");
			u.searchParams.set("order", "desc");
			u.searchParams.set("per_page", String(i.max));
			const j = await call("github", u.href, { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" });
			const out: SearchOut = { hits: [], snapshots: new Map(), dropped: 0 };
			for (const it of (j.items as Record<string, unknown>[] | undefined) ?? []) {
				const date = String(it.created_at ?? "");
				const url = String(it.html_url ?? "");
				if (!/^https:\/\/github\.com\//.test(url) || !inWindow(date, i.days)) {
					out.dropped++;
					continue;
				}
				const title = String(it.title ?? "");
				const body = htmlToText(String(it.body ?? "")).slice(0, 8000);
				const text = [title, body].filter(Boolean).join("\n\n");
				const ref = `gh:${String(it.id ?? url)}`;
				const reactions = (it.reactions as { total_count?: number } | undefined)?.total_count;
				out.hits.push({ ref, title, text: cutText(body || title, HIT_TEXT), url, date, score: typeof reactions === "number" ? reactions : null, comments: typeof it.comments === "number" ? it.comments : null });
				out.snapshots.set(ref, { kind: "github", url, title: title || null, author: (it.user as { login?: string } | undefined)?.login ?? null, publishedAt: date, text });
			}
			return out;
		},
	};
}
export type Sources = ReturnType<typeof createSources>;
