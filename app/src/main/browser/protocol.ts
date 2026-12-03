import type { BrowserChannel, SiteDef } from "@shared/browser/sites";
import type { PageSignals } from "@shared/browser/stops";

/** Messages between main and one browser host (a utilityProcess that owns one Chrome on one site profile). */
export type HostOps = {
	open: { args: { dir: string; channel: BrowserChannel; minimize: boolean; site: Pick<SiteDef, "origin" | "hosts" | "devOnly"> }; value: { version: string } };
	goto: { args: { url: string }; value: PageInfo };
	snapshot: { args: { maxChars: number; depth?: number }; value: PageInfo & { text: string; cut: boolean } };
	click: { args: { ref: string; name: string }; value: PageInfo & { by: Found } };
	type: { args: { ref: string; name: string; text: string }; value: PageInfo & { by: Found } };
	screenshot: { args: Record<string, never>; value: { base64: string } };
	check: { args: { url: string }; value: { finalUrl: string; hasPasswordField: boolean } };
	/** Where the page is, and the main-window jumps the domain list stopped since the last look (TASK-122). */
	where: { args: Record<string, never>; value: PageInfo & { refused: string[] } };
	/** What the page shows, for the stop rules (TASK-123). */
	inspect: { args: Record<string, never>; value: PageSignals };
	/** Hand-off (TASK-124): the window comes to the front for the owner, or goes back down. */
	show: { args: { front: boolean }; value: null };
	/**
	 * Page reading (TASK-120): a page that needs JavaScript, in a fresh headless browser with an empty profile (never
	 * a site profile). Public addresses only, for the page and for every file it loads. The host ends after.
	 */
	render: { args: { url: string; channel: BrowserChannel; allowLocal: string[] }; value: { url: string; status: number | null; html: string } };
	/** The domain list guard: off while the owner has the window (hand-off), on again after. */
	guard: { args: { on: boolean }; value: null };
	close: { args: Record<string, never>; value: null };
};
export type HostOp = keyof HostOps;
export type PageInfo = { url: string; title: string };
/** How the element was found: by its ref, or (an old ref) by its exact name when only one element has it. */
export type Found = "ref" | "name";

export type ToHost = { t: "call"; id: number; op: HostOp; args: unknown };
/** A host error that starts with this is a stop (TASK-123): "STOP:card:<reason>". */
export const STOP_PREFIX = "STOP:";

export type FromHost = { t: "result"; id: number; ok: true; value: unknown } | { t: "result"; id: number; ok: false; error: string };
