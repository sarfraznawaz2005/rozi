import { z } from "zod";
import { defineTool, type ToolDef } from "./registry";

/**
 * Read-only web tools (Epic 6C). Main does the network work: agents never get the search key, and a page can
 * never reach this PC or the owner's home network.
 * - web_read (TASK-120): one public page as clean Markdown (fetch first, a browser only for JavaScript pages).
 * - web_search (TASK-121): the owner's search service (Tavily key or own SearXNG), a few results.
 * Both outputs are outside content: they taint the run (shell commands then ask first).
 */
export const WEB_TOOLS = ["web_read", "web_search"] as const;

export type WebCall = (op: "read" | "search" | "submit_policy" | "submit_way" | "hn" | "github" | "pastes" | "submit_demand", args: Record<string, unknown>) => Promise<unknown>;

const host = (url: string) => {
	try {
		return new URL(url).host;
	} catch {
		return "page";
	}
};

const ReadInput = z.object({ url: z.string().min(1).max(2000).describe("A full public web address, https://...") });
const SearchInput = z.object({
	query: z.string().trim().min(2).max(300).describe("The search words."),
	max: z.number().int().min(1).max(10).optional().describe("How many results, 1 to 10. Default 5."),
});

export function webTools(call: WebCall): ToolDef[] {
	return [
		defineTool({
			name: "web_read",
			description: "Reads one public web page and returns its main text as Markdown (menus and ads removed). Long pages are cut. Pages on this PC or the home network are refused.",
			input: ReadInput,
			approval: "none",
			timeoutMs: 90_000,
			untrustedOutput: { source: (i) => `web:${host(i.url)}` },
			handler: async (i) => call("read", { url: i.url }),
		}),
		defineTool({
			name: "web_search",
			description: "Searches the web with the owner's search service. Returns titles, addresses and short snippets. Use web_read to read a result.",
			input: SearchInput,
			approval: "none",
			timeoutMs: 30_000,
			untrustedOutput: { source: () => "web:search" },
			handler: async (i) => ({ results: await call("search", { query: i.query, max: i.max ?? 5 }) }),
		}),
	] as ToolDef[];
}
