import { z } from "zod";
import { defineChannel, NoInput } from "./channels";

/**
 * Web search setup (TASK-121, owner task TASK-027). The owner's own free-tier key (Tavily) or the address of a
 * SearXNG the owner runs. The key is sealed in main and never comes back to the page.
 */
export const SearchProvider = z.enum(["tavily", "searxng"]);
export type SearchProvider = z.infer<typeof SearchProvider>;

export const SearchView = z.object({
	provider: SearchProvider.nullable(),
	/** A key is saved (its value never leaves main). */
	hasKey: z.boolean(),
	url: z.string().nullable(),
	/** Searches today and the day's limit. */
	usedToday: z.number(),
	dailyLimit: z.number(),
	/** The key could not be opened (Windows user changed): enter it again. */
	keyLost: z.boolean(),
});
export type SearchView = z.infer<typeof SearchView>;

export const SearchSave = z.object({
	provider: SearchProvider.nullable(),
	/** Omit to keep the saved key. An empty string removes it. */
	apiKey: z.string().max(300).optional(),
	url: z.url().max(300).nullable().optional(),
	dailyLimit: z.number().int().min(1).max(500).optional(),
});

export const SearchResult = z.object({ title: z.string(), url: z.string(), snippet: z.string() });
export type SearchResult = z.infer<typeof SearchResult>;

export const webChannels = {
	searchGet: defineChannel("web:search:get", NoInput, SearchView),
	searchSave: defineChannel("web:search:save", SearchSave, SearchView),
	/** One real search with the saved setup ("Test"), so the owner sees it works. */
	searchTest: defineChannel("web:search:test", NoInput, z.object({ ok: z.boolean(), count: z.number(), error: z.string().nullable() })),
};
