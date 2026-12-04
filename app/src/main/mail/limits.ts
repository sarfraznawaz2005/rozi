import { createHash, randomUUID } from "node:crypto";
import type { Db } from "../db/connection";
import { inTransaction } from "../db/connection";

/**
 * Mail send limits (TASK-158, PLAN section 7a "Other safety"). Code, no AI. One step checks the limits and writes the
 * decision in the same IMMEDIATE transaction (migration 32 `mail_sends`), so a restart keeps every count and two
 * sends at once cannot both pass. A send that later fails still counts: it may have left.
 * The send gate (send.ts, TASK-156) calls `decide` after the approval is used up, and sends only on `ok`.
 */
export const MAIL_LIMITS = {
	perHour: 10,
	perDay: 40,
	/** No second reply to the same address within this time. */
	cooldownMinutes: 15,
	perAddressPerDay: 5,
} as const;

export const addressHash = (address: string) => createHash("sha256").update(address.trim().toLowerCase(), "utf8").digest("hex");

export type MailDecision = { ok: true } | { ok: false; reason: string };

export function createMailLimits(deps: { getDb: () => Db; now?: () => Date; log?: (outcome: "ok" | "failed", summary: string) => void }) {
	const now = () => deps.now?.() ?? new Date();
	return {
		/** Check and record one send to `to`. Refusals are recorded too (audit). The address itself is never stored. */
		decide(to: string): MailDecision {
			const d = deps.getDb();
			const t = now();
			const since = (ms: number) => new Date(t.getTime() - ms).toISOString();
			const h = addressHash(to);
			const result = inTransaction((): MailDecision => {
				const count = (sql: string, ...args: string[]) => Number((d.prepare(sql).get(...args) as { n: number }).n);
				const hour = count("SELECT count(*) AS n FROM mail_sends WHERE outcome = 'allowed' AND decided_at > ?", since(3_600_000));
				const day = count("SELECT count(*) AS n FROM mail_sends WHERE outcome = 'allowed' AND decided_at > ?", since(86_400_000));
				const recent = count("SELECT count(*) AS n FROM mail_sends WHERE outcome = 'allowed' AND to_hash = ? AND decided_at > ?", h, since(MAIL_LIMITS.cooldownMinutes * 60_000));
				const addrDay = count("SELECT count(*) AS n FROM mail_sends WHERE outcome = 'allowed' AND to_hash = ? AND decided_at > ?", h, since(86_400_000));
				const reason =
					hour >= MAIL_LIMITS.perHour
						? `Rozi sent ${hour} emails in the last hour. The limit is ${MAIL_LIMITS.perHour}. Try again later.`
						: day >= MAIL_LIMITS.perDay
							? `Rozi sent ${day} emails in the last 24 hours. The limit is ${MAIL_LIMITS.perDay}. Try again tomorrow.`
							: recent > 0
								? `Rozi replied to this address less than ${MAIL_LIMITS.cooldownMinutes} minutes ago. Wait, then send.`
								: addrDay >= MAIL_LIMITS.perAddressPerDay
									? `Rozi sent ${addrDay} emails to this address in the last 24 hours. The limit is ${MAIL_LIMITS.perAddressPerDay}.`
									: null;
				d.prepare("INSERT INTO mail_sends (id, to_hash, outcome, reason, decided_at) VALUES (?, ?, ?, ?, ?)").run(randomUUID(), h, reason ? "refused" : "allowed", reason, t.toISOString());
				return reason ? { ok: false, reason } : { ok: true };
			}, d);
			deps.log?.(result.ok ? "ok" : "failed", result.ok ? "Mail send limit check: allowed." : `Mail send refused by the limits: ${result.reason}`);
			return result;
		},
	};
}

/**
 * No replies to auto-replies or bulk mail (RFC 3834 Auto-Submitted, Precedence, list and auto-reply headers, and
 * no-reply senders). Added with TASK-158; the mail reader (TASK-153) passes the headers.
 */
export function isAutoReply(headers: Record<string, string | undefined>, from: string): boolean {
	const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), (v ?? "").toLowerCase()]));
	if (h["auto-submitted"] && h["auto-submitted"] !== "no") return true;
	if (/\b(bulk|list|junk|auto_reply)\b/.test(h.precedence ?? "")) return true;
	if (h["list-id"] || h["list-unsubscribe"] || h["x-autoreply"] || h["x-autorespond"] || h["x-auto-response-suppress"]) return true;
	return /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounce[s]?)([+.-][^@]*)?@/i.test(from.trim());
}
