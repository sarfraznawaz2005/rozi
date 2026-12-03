import { existsSync } from "node:fs";
import { findBrowser } from "@shared/browser/sites";
import { webChannels } from "@shared/ipc/web";
import { activity } from "../activity";
import { writeLog } from "../app/logger";
import { spawnHost } from "../browser";
import { repos } from "../db/repos";
import { handle } from "../ipc/register";
import { keystore } from "../security/safe-storage";
import type { HostOps } from "../browser/protocol";
import { fetchPublic, WebError } from "./net";
import { cut, htmlToMarkdown, needsJavaScript, READ_MAX_CHARS } from "./read";
import { createSearch, type Search } from "./search";

/** Dev check only (test hooks): local origins the page reader may read. A packaged Rozi never has one. */
const allowLocal = new Set<string>();
/** The local origins a dev check allowed (empty in normal use). */
export const allowLocalOrigins = (): ReadonlySet<string> => allowLocal;
export function allowLocalOrigin(origin: string): void {
	allowLocal.add(new URL(origin).origin);
}

export interface ReadResult {
	url: string;
	title: string;
	markdown: string;
	cut: boolean;
	/** The text came from a browser (the page needs JavaScript). */
	rendered: boolean;
	article: boolean;
	note?: string;
}

/** A page that needs JavaScript: a fresh headless browser with an empty profile, in its own host process. */
function render(url: string): Promise<HostOps["render"]["value"]> {
	const b = findBrowser(process.env, existsSync);
	if (!b) return Promise.reject(new WebError("The page needs JavaScript, and no Chrome or Edge is installed to show it."));
	const host = spawnHost();
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			host.kill();
			reject(new WebError("The page took too long to show."));
		}, 60_000);
		host.onMessage((m) => {
			if (m.t !== "result" || m.id !== 1) return;
			clearTimeout(timer);
			if (m.ok) resolve(m.value as HostOps["render"]["value"]);
			else reject(new WebError(`The page could not be shown: ${m.error}`));
		});
		host.onExit(() => {
			clearTimeout(timer);
			reject(new WebError("The page could not be shown (the browser closed)."));
		});
		host.post({ t: "call", id: 1, op: "render", args: { url, channel: b.channel, allowLocal: [...allowLocal] } });
	});
}

const decode = (body: Buffer, contentType: string): string => {
	const cs = /charset=([\w-]+)/i.exec(contentType)?.[1] ?? "utf-8";
	try {
		return new TextDecoder(cs).decode(body);
	} catch {
		return new TextDecoder("utf-8").decode(body);
	}
};

/**
 * Reads one public page as clean Markdown (TASK-120): a plain fetch first; a browser only when the page shows its
 * text with JavaScript. Public addresses only.
 */
export async function readPage(url: string, maxChars = READ_MAX_CHARS): Promise<ReadResult> {
	const r = await fetchPublic(url, { allowLocal });
	if (r.status >= 400) throw new WebError(`The page answered ${r.status}${r.status === 403 || r.status === 429 ? " (the site refused Rozi)" : ""}.`);
	const ct = r.contentType.toLowerCase();
	if (/text\/plain|text\/markdown|application\/json|\+json|text\/csv|application\/atom\+xml|application\/rss\+xml/.test(ct)) {
		const c = cut(decode(r.body, ct), maxChars);
		return { url: r.url, title: "", markdown: c.text, cut: c.cut, rendered: false, article: false };
	}
	if (ct && !/html|xml/.test(ct)) throw new WebError(`That address is a ${ct.split(";")[0]} file, not a web page. Rozi reads web pages only.`);
	const html = decode(r.body, ct);
	let page = htmlToMarkdown(html, r.url);
	let finalUrl = r.url;
	let rendered = false;
	let note: string | undefined;
	if (needsJavaScript(html, page)) {
		try {
			const out = await render(r.url);
			page = htmlToMarkdown(out.html, out.url);
			finalUrl = out.url;
			rendered = true;
		} catch (err) {
			note = `The page needs JavaScript and could not be shown: ${(err as Error).message}`;
		}
	}
	const c = cut(page.markdown, maxChars);
	if (c.cut) note = [note, "The page is long: the text was cut."].filter(Boolean).join(" ");
	return { url: finalUrl, title: page.title, markdown: c.text, cut: c.cut, rendered, article: page.article, ...(note ? { note } : {}) };
}

let search: Search | null = null;
let tavilyUrl: string | undefined;
/** Dev check only: a local fake search service. */
export function setTestTavilyUrl(url: string | null): void {
	tavilyUrl = url ?? undefined;
	search = null;
}
export function webSearch(): Search {
	search ??= createSearch({ settings: repos.settings, keystore, ...(tavilyUrl ? { tavilyUrl } : {}) });
	return search;
}

export function registerWebIpc(): void {
	handle(webChannels.searchGet, () => webSearch().view());
	handle(webChannels.searchSave, async (input) => {
		const v = await webSearch().save(input);
		// The key itself is never written to the log or the Activity Log.
		writeLog("web", "info", `web search setup saved: ${v.provider ?? "off"}, key ${v.hasKey ? "saved" : "none"}${v.url ? ", SearXNG address set" : ""}`);
		activity().add({ actor: "owner", kind: "credential", outcome: "ok", summary: `Web search setup: ${v.provider === "tavily" ? "Tavily key" : v.provider === "searxng" ? "SearXNG address" : "off"}` });
		return v;
	});
	handle(webChannels.searchTest, async () => {
		try {
			const r = await webSearch().search("Pakistan freelancing payout methods", 3);
			return { ok: r.length > 0, count: r.length, error: r.length ? null : "The search worked but found nothing." };
		} catch (err) {
			return { ok: false, count: 0, error: (err as Error).message };
		}
	});
}
