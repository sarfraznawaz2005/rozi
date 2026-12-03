import type { Repos } from "../db/repos";

/**
 * Plan and rate limits (PLAN section 9, "Rate limits").
 *
 * When a provider says "limit reached", Rozi notes the provider and the time the limit ends.
 * Until then the router skips that provider, and the run queue waits (or asks the owner
 * about a paid key). The notes live in settings, so a restart does not forget them.
 */

export type LimitKind = "session" | "weekly" | "rate";

export interface ProviderLimit {
	providerId: string;
	providerName: string;
	kind: LimitKind;
	/** ISO time when work can go on. */
	until: string;
	/** The provider's words, cut short. */
	message: string;
	at: string;
}

const KEY = "ai.limits";

/** When the message says no time: a short wait for a rate limit, longer for plan limits. Rozi then tries again. */
export const DEFAULT_WAIT_MS: Record<LimitKind, number> = { rate: 60_000, session: 60 * 60_000, weekly: 6 * 60 * 60_000 };
/** Never trust a reset time further away than this. */
const MAX_WAIT_MS = 8 * 24 * 60 * 60_000;

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** "3pm", "3:30 pm", "15:00" -> hours and minutes, or null. */
function clock(s: string): [number, number] | null {
	const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(s.trim());
	if (!m) return null;
	let h = Number(m[1]);
	const min = Number(m[2] ?? 0);
	const ap = m[3]?.toLowerCase();
	if (!ap && !m[2]) return null; // a bare number is not a time
	if (ap === "pm" && h < 12) h += 12;
	if (ap === "am" && h === 12) h = 0;
	if (h > 23 || min > 59) return null;
	return [h, min];
}

/**
 * Reads a limit message. Knows the Claude forms ("session limit · resets 3pm",
 * "5-hour limit reached ∙ resets 1am", "weekly limit reached · resets Mon 9am",
 * "Claude AI usage limit reached|1717000000", "Your limit will reset at 5pm (Asia/Karachi)")
 * and general ones ("try again in 20s", "retry after 2 minutes").
 * Times without a zone are read in this PC's zone.
 */
export function parseLimitMessage(text: string, now: Date = new Date()): { kind: LimitKind; resetsAt: Date | null } {
	const t = text.toLowerCase();
	const kind: LimitKind = /week|7.?day|seven.?day/.test(t) ? "weekly" : /session|5.?hour|five.?hour|usage limit|plan limit/.test(t) ? "session" : "rate";
	const ok = (d: Date) => d.getTime() > now.getTime() && d.getTime() - now.getTime() <= MAX_WAIT_MS;

	// Unix seconds after a bar: "...limit reached|1717000000".
	const unix = /\|\s*(\d{10})\b/.exec(t);
	if (unix) {
		const d = new Date(Number(unix[1]) * 1000);
		if (ok(d)) return { kind, resetsAt: d };
	}
	// "in 20s", "in 2 hours", "after 30 minutes".
	const rel = /(?:in|after)\s+(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)\b/.exec(t);
	if (rel) {
		const n = Number(rel[1]);
		const u = rel[2]![0];
		const ms = n * (u === "s" ? 1_000 : u === "m" ? 60_000 : u === "h" ? 3_600_000 : 86_400_000);
		const d = new Date(now.getTime() + ms);
		if (ok(d)) return { kind, resetsAt: d };
	}
	// "resets Mon 9am", "reset at 5pm", "resets 3:30 pm".
	const at = /resets?\s+(?:at\s+)?(?:(sun|mon|tue|wed|thu|fri|sat)[a-z]*\s+)?(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/.exec(t);
	if (at) {
		const hm = clock(at[2]!);
		if (hm) {
			const d = new Date(now);
			d.setHours(hm[0], hm[1], 0, 0);
			if (at[1]) {
				const add = (DAYS.indexOf(at[1]) - d.getDay() + 7) % 7;
				d.setDate(d.getDate() + add);
				if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 7);
			} else if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
			if (ok(d)) return { kind, resetsAt: d };
		}
	}
	return { kind, resetsAt: null };
}

export function createLimits(deps: { repos: Pick<Repos, "settings">; now?: () => Date }) {
	const now = () => deps.now?.() ?? new Date();
	const read = (): ProviderLimit[] => {
		const v = deps.repos.settings.get<ProviderLimit[]>(KEY);
		return Array.isArray(v) ? v.filter((l) => l && typeof l.providerId === "string" && typeof l.until === "string") : [];
	};
	const write = (list: ProviderLimit[]) => deps.repos.settings.set(KEY, list);
	const isLive = (l: ProviderLimit) => Date.parse(l.until) > now().getTime();

	return {
		/**
		 * A provider said "limit reached". `retryAfter` (ISO) is used when the provider sent a time;
		 * else the time in the message; else a default wait for the kind of limit.
		 */
		record(p: { id: string; name: string }, message: string, retryAfter?: string | null): ProviderLimit {
			const parsed = parseLimitMessage(message, now());
			const given = retryAfter ? Date.parse(retryAfter) : NaN;
			const untilMs = Number.isFinite(given) && given > now().getTime() ? Math.min(given, now().getTime() + MAX_WAIT_MS) : (parsed.resetsAt?.getTime() ?? now().getTime() + DEFAULT_WAIT_MS[parsed.kind]);
			const l: ProviderLimit = { providerId: p.id, providerName: p.name, kind: parsed.kind, until: new Date(untilMs).toISOString(), message: message.slice(0, 300), at: now().toISOString() };
			write([...read().filter((x) => x.providerId !== p.id && isLive(x)), l]);
			return l;
		},
		/** The limit on a provider now, or null. */
		active(providerId: string): ProviderLimit | null {
			return read().find((l) => l.providerId === providerId && isLive(l)) ?? null;
		},
		/** Every limit that has not ended, soonest end first. */
		list(): ProviderLimit[] {
			return read()
				.filter(isLive)
				.sort((a, b) => Date.parse(a.until) - Date.parse(b.until));
		},
		/** The owner says the limit is over (for example after an upgrade). */
		clear(providerId: string): void {
			write(read().filter((l) => l.providerId !== providerId && isLive(l)));
		},
	};
}

export type Limits = ReturnType<typeof createLimits>;
