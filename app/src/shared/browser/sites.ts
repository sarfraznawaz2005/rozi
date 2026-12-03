import { z } from "zod";

/**
 * Websites Rozi may open in the owner's installed Chrome or Edge (TASK-117, PLAN section 2 rule 2).
 * One saved profile (a Chrome user data folder) per site. The owner signs in; Rozi never types a password.
 *
 * - No site is built in yet: no catalog way allows browser use (botPolicy "browser"), and each site's
 *   automation rule must be checked first (PLAN section 12). Phase 6B adds domain lists and money stops.
 * - A dev build with test hooks adds one local test site (http://127.0.0.1 only).
 */

export const SITE_ID_RE = /^[a-z0-9-]{2,40}$/;
export const BrowserChannel = z.enum(["chrome", "msedge"]);
export type BrowserChannel = z.infer<typeof BrowserChannel>;
export const CHANNEL_LABEL: Record<BrowserChannel, string> = { chrome: "Google Chrome", msedge: "Microsoft Edge" };

export const SiteDef = z.object({
	id: z.string().regex(SITE_ID_RE),
	name: z.string().min(1).max(80),
	/** The site's own origin, for example "https://www.example.com". */
	origin: z.url(),
	/**
	 * The site's domain list (TASK-122): other hosts its pages may load in the main window (for example a sign-in
	 * host). Exact host names, or "*.example.com" for the domain and every subdomain. Nothing else ever opens.
	 */
	hosts: z.array(z.string().regex(/^(?:\*\.)?[a-z0-9.-]+$/).max(200)).max(20).default([]),
	/** The page the owner signs in on. */
	signInUrl: z.url(),
	/** A page that shows the owner's account when signed in. */
	checkUrl: z.url(),
	/** Signed out when the check page ends on a URL that matches this (a regex on the path), or shows a password field. */
	signedOutPath: z.string().max(200).nullable(),
	/** Page paths (regex) this site keeps for the owner: the agent stops there and hands over (TASK-123). */
	blockedPaths: z.array(z.string().max(200)).max(30).default([]),
	/** Dev check only (test hooks on). */
	devOnly: z.boolean().default(false),
});
export type SiteDef = z.infer<typeof SiteDef>;

/** Real sites. Empty until a site's automation rule is checked (PLAN section 12). */
export const BUILT_IN_SITES: readonly SiteDef[] = [];

export const SiteState = z.enum(["unknown", "signing-in", "signed-in", "signed-out"]);
export type SiteState = z.infer<typeof SiteState>;

export const SiteView = z.object({
	id: z.string(),
	name: z.string(),
	origin: z.string(),
	channel: BrowserChannel.nullable(),
	state: SiteState,
	checkedAt: z.string().nullable(),
	signedInAt: z.string().nullable(),
	/** A Chrome or Edge on the profile is open now (sign-in window or an agent's page). */
	open: z.boolean(),
	devOnly: z.boolean(),
});
export type SiteView = z.infer<typeof SiteView>;

const LOCAL_HOSTS = new Set(["127.0.0.1"]);

/**
 * Is this URL on the site? Exact origin host or a listed host, https only (http only for a dev site on 127.0.0.1).
 * No credentials in the URL. A page cannot steer the browser to another site this way (PLAN section 5).
 */
export function onSite(raw: string, site: Pick<SiteDef, "origin" | "hosts" | "devOnly">): boolean {
	let u: URL;
	try {
		u = new URL(raw);
	} catch {
		return false;
	}
	if (u.username || u.password) return false;
	const home = new URL(site.origin);
	const local = site.devOnly && LOCAL_HOSTS.has(home.hostname);
	if (u.protocol !== "https:" && !(local && u.protocol === "http:")) return false;
	if (local) return u.host === home.host;
	const h = u.hostname.toLowerCase();
	if (h === home.hostname) return true;
	return site.hosts.some((p) => (p.startsWith("*.") ? h === p.slice(2) || h.endsWith(p.slice(1)) : h === p));
}

/** Where Windows keeps Chrome and Edge (per machine, then per user). */
export function browserPaths(env: Record<string, string | undefined>): Record<BrowserChannel, string[]> {
	const pf = env["ProgramFiles"] ?? "C:\\Program Files";
	const pf86 = env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
	const local = env["LOCALAPPDATA"];
	const list = (rel: string) => [`${pf}\\${rel}`, `${pf86}\\${rel}`, ...(local ? [`${local}\\${rel}`] : [])];
	return { chrome: list("Google\\Chrome\\Application\\chrome.exe"), msedge: list("Microsoft\\Edge\\Application\\msedge.exe") };
}

export const NO_BROWSER =
	"Rozi needs Google Chrome or Microsoft Edge on this PC. Install Chrome from https://www.google.com/chrome/ (or Edge from https://www.microsoft.com/edge), then try again.";

/** Chrome first, then Edge. `want`: a profile made with one browser opens only with that browser. */
export function findBrowser(env: Record<string, string | undefined>, exists: (p: string) => boolean, want?: BrowserChannel | null): { channel: BrowserChannel; exe: string } | null {
	const paths = browserPaths(env);
	for (const channel of want ? [want] : (["chrome", "msedge"] as const)) {
		const exe = paths[channel].find(exists);
		if (exe) return { channel, exe };
	}
	return null;
}

/** Signed out: the check page ended on the sign-in path, or it shows a password field. Cookie values are never read. */
export function looksSignedOut(site: Pick<SiteDef, "signedOutPath">, finalUrl: string, hasPasswordField: boolean): boolean {
	if (hasPasswordField) return true;
	if (!site.signedOutPath) return false;
	try {
		return new RegExp(site.signedOutPath, "i").test(new URL(finalUrl).pathname);
	} catch {
		return false;
	}
}

/**
 * Rate limit for safety (TASK-117): at least `gapMs` between two actions on one site, and at most `perMinute`
 * page loads a minute. Returns how long to wait before the next action (0: go now) and records it.
 */
export function createRateLimiter(o: { gapMs: number; perMinute: number; now?: () => number }) {
	const now = o.now ?? Date.now;
	const last = new Map<string, number>();
	const loads = new Map<string, number[]>();
	return {
		/** Milliseconds to wait, then the action is counted at that time. */
		take(site: string, load: boolean): number {
			const t = now();
			let at = Math.max(t, (last.get(site) ?? -Infinity) + o.gapMs);
			if (load) {
				const recent = (loads.get(site) ?? []).filter((x) => x > at - 60_000);
				if (recent.length >= o.perMinute) at = Math.max(at, recent[recent.length - o.perMinute]! + 60_000);
				recent.push(at);
				loads.set(site, recent);
			}
			last.set(site, at);
			return at - t;
		},
	};
}

export const RATE = { gapMs: 1_000, perMinute: 20 } as const;
/** The longest snapshot an agent gets. Longer ones are cut, with a note. */
export const SNAPSHOT_MAX_CHARS = 12_000;
