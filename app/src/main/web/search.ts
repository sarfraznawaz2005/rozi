import type { SearchProvider, SearchResult, SearchView } from "@shared/ipc/web";
import type { Keystore } from "../security/keystore";

/**
 * Web search (TASK-121). The owner's free-tier key (Tavily) or the owner's own SearXNG, by plain fetch. Rozi
 * never scrapes a search engine. The key is sealed (safeStorage) in the settings table and opened only in main,
 * for the call. Results are untrusted text. A day limit keeps a free plan from running out.
 */

const K = { provider: "web.search.provider", key: "web.search.key", url: "web.search.url", limit: "web.search.dailyLimit", used: "web.search.used" } as const;
export const TAVILY_URL = "https://api.tavily.com/search";
export const DEFAULT_DAILY = 40;
export const NOT_SET = "Web search is not set up. Stop, and ask the owner to add a search key (Settings, Web search).";

export class SearchError extends Error {}

export interface SearchDeps {
	settings: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void; remove(key: string): boolean };
	keystore: Pick<Keystore, "seal" | "open">;
	fetch?: typeof fetch;
	now?: () => Date;
	/** Tests: another Tavily address (a local fake). */
	tavilyUrl?: string;
}

const day = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const b64 = { to: (u: Uint8Array) => Buffer.from(u).toString("base64"), from: (s: string) => new Uint8Array(Buffer.from(s, "base64")) };

export function createSearch(deps: SearchDeps) {
	const f = deps.fetch ?? fetch;
	const now = () => deps.now?.() ?? new Date();
	let keyLost = false;

	const used = (): number => {
		const u = deps.settings.get<{ day: string; n: number }>(K.used);
		return u && u.day === day(now()) ? u.n : 0;
	};
	const limit = () => deps.settings.get<number>(K.limit) ?? DEFAULT_DAILY;

	const view = (): SearchView => ({
		provider: deps.settings.get<SearchProvider>(K.provider) ?? null,
		hasKey: !!deps.settings.get<string>(K.key),
		url: deps.settings.get<string>(K.url) ?? null,
		usedToday: used(),
		dailyLimit: limit(),
		keyLost,
	});

	async function key(): Promise<string> {
		const sealed = deps.settings.get<string>(K.key);
		if (!sealed) return "";
		try {
			const k = await deps.keystore.open(b64.from(sealed));
			keyLost = false;
			return k;
		} catch {
			keyLost = true;
			throw new SearchError("Rozi could not open the saved search key. Ask the owner to enter it again (Settings, Web search).");
		}
	}

	const short = (s: unknown, n: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

	async function tavily(query: string, max: number): Promise<SearchResult[]> {
		const k = await key();
		if (!k) throw new SearchError(NOT_SET);
		const r = await f(deps.tavilyUrl ?? TAVILY_URL, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${k}` },
			body: JSON.stringify({ query, max_results: max, search_depth: "basic", include_answer: false, include_raw_content: false, include_images: false }),
			signal: AbortSignal.timeout(20_000),
		}).catch((e: Error) => {
			throw new SearchError(`The search service could not be reached (${e.name === "TimeoutError" ? "time-out" : e.message}).`);
		});
		if (r.status === 401) throw new SearchError("The search service refused the key (401). Ask the owner to check the key (Settings, Web search).");
		if (r.status === 429) throw new SearchError(`The search service asks Rozi to slow down (429${r.headers.get("retry-after") ? `, wait ${r.headers.get("retry-after")} s` : ""}). Try later.`);
		if (r.status === 432 || r.status === 433) throw new SearchError(`The search key's plan limit is used up (${r.status}). Search works again when the plan resets.`);
		if (!r.ok) throw new SearchError(`The search service answered ${r.status}.`);
		const body = (await r.json().catch(() => null)) as { results?: { title?: string; url?: string; content?: string }[] } | null;
		return (body?.results ?? []).filter((x) => /^https?:\/\//i.test(x.url ?? "")).map((x) => ({ title: short(x.title, 200), url: String(x.url), snippet: short(x.content, 500) }));
	}

	async function searxng(base: string, query: string, max: number): Promise<SearchResult[]> {
		const u = new URL("search", base.endsWith("/") ? base : `${base}/`);
		u.searchParams.set("q", query);
		u.searchParams.set("format", "json");
		const r = await f(u, { signal: AbortSignal.timeout(20_000) }).catch((e: Error) => {
			throw new SearchError(`The SearXNG address could not be reached (${e.message}).`);
		});
		if (r.status === 403) throw new SearchError("SearXNG refused JSON answers (403). In its settings.yml, add json to search.formats.");
		if (!r.ok) throw new SearchError(`SearXNG answered ${r.status}.`);
		const body = (await r.json().catch(() => null)) as { results?: { title?: string; url?: string; content?: string }[] } | null;
		return (body?.results ?? [])
			.filter((x) => /^https?:\/\//i.test(x.url ?? ""))
			.slice(0, max)
			.map((x) => ({ title: short(x.title, 200), url: String(x.url), snippet: short(x.content, 500) }));
	}

	return {
		view,

		async save(input: { provider: SearchProvider | null; apiKey?: string; url?: string | null; dailyLimit?: number }): Promise<SearchView> {
			if (input.provider) deps.settings.set(K.provider, input.provider);
			else deps.settings.remove(K.provider);
			if (input.apiKey !== undefined) {
				const k = input.apiKey.trim();
				if (k) deps.settings.set(K.key, b64.to(await deps.keystore.seal(k)));
				else deps.settings.remove(K.key);
				keyLost = false;
			}
			if (input.url !== undefined) {
				if (input.url) deps.settings.set(K.url, input.url);
				else deps.settings.remove(K.url);
			}
			if (input.dailyLimit !== undefined) deps.settings.set(K.limit, input.dailyLimit);
			return view();
		},

		/** One search. Counts toward the day's limit only when the service was asked. */
		async search(query: string, max = 5): Promise<SearchResult[]> {
			const q = query.replace(/\s+/g, " ").trim();
			if (!q) throw new SearchError("The search words are empty.");
			const provider = deps.settings.get<SearchProvider>(K.provider);
			if (!provider) throw new SearchError(NOT_SET);
			if (used() >= limit()) throw new SearchError(`Rozi did ${limit()} web searches today, the day's limit. Try tomorrow, or the owner can raise the limit (Settings, Web search).`);
			const n = Math.min(Math.max(1, max), 10);
			const url = deps.settings.get<string>(K.url);
			if (provider === "searxng" && !url) throw new SearchError(NOT_SET);
			deps.settings.set(K.used, { day: day(now()), n: used() + 1 });
			return provider === "tavily" ? tavily(q, n) : searxng(url!, q, n);
		},
	};
}

export type Search = ReturnType<typeof createSearch>;
