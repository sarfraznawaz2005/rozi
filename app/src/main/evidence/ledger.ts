import type { SourceKind } from "@shared/evidence/evidence";
import type { Snapshot } from "./store";

/**
 * What each agent run saw (TASK-128 to 133): the pages it read with web_read, the search hits and the pastes it got.
 * A quote counts only when it is in one of these. Kept in memory for the last 20 runs; a snapshot is written to the
 * evidence store only when a finding cites it.
 */

const MAX_PER_RUN = 120;
const runs = new Map<string, { pages: { urls: string[]; text: string; title: string }[]; refs: Map<string, Snapshot> }>();

function of(runId: string) {
	let r = runs.get(runId);
	if (!r) {
		r = { pages: [], refs: new Map() };
		runs.set(runId, r);
		while (runs.size > 20) runs.delete(runs.keys().next().value!);
	}
	return r;
}

/** The kind of a page by its host: arXiv, a public job board, or any other web page. */
export function pageKind(url: string): SourceKind {
	try {
		const h = new URL(url).hostname.toLowerCase();
		if (h === "export.arxiv.org" || h === "arxiv.org") return "arxiv";
		if (h === "boards-api.greenhouse.io" || h === "api.lever.co" || h === "api.ashbyhq.com") return "jobs";
	} catch {
		/* not a URL */
	}
	return "web";
}

export const ledger = {
	/** A page the run read with web_read (the asked and the final address). */
	page(runId: string, asked: string, page: { url: string; markdown: string; title?: string }): void {
		const r = of(runId);
		if (r.pages.length < MAX_PER_RUN) r.pages.push({ urls: [...new Set([asked, page.url])], text: page.markdown, title: page.title ?? "" });
	},
	/** Search hits or pastes the run got, by ref. */
	refs(runId: string, snaps: Map<string, Snapshot>): void {
		const r = of(runId);
		for (const [k, v] of snaps) if (r.refs.size < MAX_PER_RUN * 2) r.refs.set(k, v);
	},
	pages(runId: string): { urls: string[]; text: string }[] {
		return runs.get(runId)?.pages ?? [];
	},
	/** A ref (search hit or paste) or a page address, as a snapshot. */
	resolve(runId: string, ref: string): Snapshot | null {
		const r = runs.get(runId);
		if (!r) return null;
		const hit = r.refs.get(ref.trim());
		if (hit) return hit;
		const norm = (u: string) => {
			try {
				const x = new URL(u);
				x.hash = "";
				return x.href.replace(/\/$/, "");
			} catch {
				return null;
			}
		};
		const want = norm(ref.trim());
		if (!want) return null;
		const p = r.pages.find((pg) => pg.urls.some((u) => norm(u) === want));
		return p ? { kind: pageKind(p.urls.at(-1)!), url: p.urls.at(-1)!, title: p.title || null, author: null, publishedAt: null, text: p.text } : null;
	},
};
