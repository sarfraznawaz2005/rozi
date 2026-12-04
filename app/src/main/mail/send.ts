import { createHash, randomUUID } from "node:crypto";
import type { gmail_v1 } from "@googleapis/gmail";
import type { Db } from "../db/connection";
import { inTransaction } from "../db/connection";
import { checkDraft, HIT_TEXT } from "./draft-filter";
import type { MailDecision } from "./limits";

/**
 * The send gate (TASK-156, PLAN section 7a steps 6 and 7). Code in main is the only sender; agents have no send tool
 * (a static test keeps `messages.send` in this file only). No AI is used here.
 * - `view` gives the page the exact recipient, subject and body, and their hash.
 * - `approve` stores one approval of that hash. It fails if the draft changed since the page loaded it.
 * - `send` re-reads the draft once, checks the hash again, runs the draft filter, uses up the approval (one approval,
 *   one email), asks the send limits, and sends those same values. A failed send is final: Rozi cannot know if the
 *   mail left, so it never sends it again on its own.
 * The recipient is the sender Google checked (From, after SPF, DKIM and DMARC). A Reply-To address is not used.
 */
export const HASH_VERSION = "rozi-mail-send-1";
/** Gmail must answer a send within this time; after it, the send counts as failed (it may still have left). */
export const SEND_TIMEOUT_MS = 30_000;
const UNKNOWN = "Rozi does not know if this email left. Look in Gmail's Sent folder. Rozi will not try again on its own.";

export class SendError extends Error {}

export interface Outgoing {
	replyId: string;
	to: string;
	subject: string;
	body: string;
	threadId: string;
	inReplyTo: string | null;
	/** True when the mail asked for replies to another address (Rozi still replies to the checked sender). */
	otherReplyTo: boolean;
}

const ADDRESS = /^[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+$/i;
const MESSAGE_ID = /^<[^<>\s@]{1,250}@[^<>\s@]{1,250}>$/;
const THREAD_ID = /^[A-Za-z0-9_-]{1,100}$/;

export const sendHash = (o: Pick<Outgoing, "to" | "subject" | "body" | "threadId" | "inReplyTo">) =>
	createHash("sha256").update(JSON.stringify([HASH_VERSION, o.to, o.subject, o.body, o.threadId, o.inReplyTo]), "utf8").digest("hex");

/** RFC 2047 for a subject that is not plain ASCII. */
const encodeHeader = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`);

/** The raw RFC 5322 mail Gmail sends. Built only from checked values; Gmail adds From and Date. */
export function buildRaw(o: Outgoing): string {
	const head = [`To: ${o.to}`, `Subject: ${encodeHeader(o.subject)}`, ...(o.inReplyTo ? [`In-Reply-To: ${o.inReplyTo}`, `References: ${o.inReplyTo}`] : []), "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64"];
	const body = Buffer.from(o.body.replace(/\r?\n/g, "\r\n"), "utf8")
		.toString("base64")
		.replace(/.{1,76}/g, "$&\r\n");
	return Buffer.from(`${head.join("\r\n")}\r\n\r\n${body}`, "utf8").toString("base64url");
}

export interface SendDeps {
	getDb: () => Db;
	withGmail: <T>(fn: (g: gmail_v1.Gmail) => Promise<T>) => Promise<T>;
	/** The send limits (limits.ts): checks and records one send. */
	decide: (to: string) => MailDecision;
	/** Links the draft may hold: the store links of live listings. */
	allowedLinks: () => string[];
	log?: (outcome: "ok" | "failed", summary: string) => void;
	now?: () => Date;
}

export interface SendView {
	to: string;
	hash: string;
	otherReplyTo: boolean;
	/** The draft filter's hits as plain text; empty when the draft may be approved. */
	blocked: string[];
	/** The newest approval of this draft, if any. */
	last: { status: "approved" | "sending" | "sent" | "failed" | "refused" | "stale"; reason: string | null; at: string } | null;
}

export function createSendGate(deps: SendDeps) {
	const now = () => (deps.now?.() ?? new Date()).toISOString();
	const log = (o: "ok" | "failed", s: string) => deps.log?.(o, s);

	/** The exact values that would be sent for this reply, or a SendError. */
	function outgoing(replyId: string): Outgoing {
		const r = deps
			.getDb()
			.prepare(
				"SELECT r.id, r.outcome, r.state, r.subject, r.body, m.status, m.from_addr, m.reply_to, m.thread_id, m.message_id, m.auto_reply FROM mail_replies r JOIN mail_messages m ON m.id = r.mail_id WHERE r.id = ?",
			)
			.get(replyId) as Record<string, string | number | null> | undefined;
		if (!r || r.outcome !== "draft" || r.subject === null || r.body === null) throw new SendError("This is not a reply draft.");
		if (r.state !== "open") throw new SendError("This draft is no longer open. Load the page again.");
		if (r.status !== "ok") throw new SendError("Rozi replies only to mail that passed the sender checks.");
		if (Number(r.auto_reply) === 1) throw new SendError("Rozi does not reply to automatic mail.");
		const to = String(r.from_addr).trim().toLowerCase();
		if (to.length > 254 || !ADDRESS.test(to)) throw new SendError("The sender address is not one clean address, so Rozi does not send to it.");
		const subject = String(r.subject);
		if (/[\r\n\0]/.test(subject) || !subject.trim() || subject.length > 300) throw new SendError("The subject must be one line of at most 300 characters.");
		const threadId = String(r.thread_id);
		if (!THREAD_ID.test(threadId)) throw new SendError("The Gmail thread ID looks wrong, so Rozi does not send.");
		const mid = r.message_id === null ? null : String(r.message_id).trim();
		const replyTo = r.reply_to === null ? null : String(r.reply_to).trim().toLowerCase();
		return { replyId, to, subject, body: String(r.body), threadId, inReplyTo: mid && MESSAGE_ID.test(mid) ? mid : null, otherReplyTo: !!replyTo && replyTo !== to };
	}

	async function filterText(o: Outgoing): Promise<string[]> {
		const res = await checkDraft({ subject: o.subject, body: o.body }, { allowedLinks: deps.allowedLinks() });
		return res.hits.map((h) => `${HIT_TEXT[h.kind]} (${h.where})`);
	}

	function last(replyId: string): SendView["last"] {
		const a = deps.getDb().prepare("SELECT status, reason, updated_at FROM mail_approvals WHERE reply_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1").get(replyId) as { status: string; reason: string | null; updated_at: string } | undefined;
		return a ? { status: a.status as NonNullable<SendView["last"]>["status"], reason: a.reason, at: a.updated_at } : null;
	}

	function finish(id: string, status: "sent" | "failed" | "refused" | "stale", reason: string | null, gmailId: string | null = null) {
		deps.getDb().prepare("UPDATE mail_approvals SET status = ?, reason = ?, gmail_id = ?, updated_at = ? WHERE id = ?").run(status, reason, gmailId, now(), id);
	}

	return {
		/** What the page shows next to an open draft. Null when the draft cannot be sent at all (the reason is in `error`). */
		async view(replyId: string): Promise<{ view: SendView | null; error: string | null; last: SendView["last"] }> {
			const l = last(replyId);
			try {
				const o = outgoing(replyId);
				return { view: { to: o.to, hash: sendHash(o), otherReplyTo: o.otherReplyTo, blocked: await filterText(o), last: l }, error: null, last: l };
			} catch (err) {
				if (err instanceof SendError) return { view: null, error: err.message, last: l };
				throw err;
			}
		},

		/** At start: a send that was still running when Rozi stopped may have left. It becomes failed and is never tried again. */
		recover(): number {
			const r = deps.getDb().prepare("UPDATE mail_approvals SET status = 'failed', reason = ?, updated_at = ? WHERE status = 'sending'").run(`Rozi stopped during the send. ${UNKNOWN}`, now());
			return Number(r.changes);
		},

		/** Last sends of replies (for handled drafts): sent or failed. */
		last,

		/** Stores one approval of exactly what the owner saw. */
		approve(replyId: string, seenHash: string): string {
			const o = outgoing(replyId);
			if (sendHash(o) !== seenHash) throw new SendError("The draft changed after you read it. Read it again, then approve.");
			const d = deps.getDb();
			const id = randomUUID();
			const t = now();
			try {
				inTransaction(() => {
					// An older approval of this draft that was never used is replaced.
					d.prepare("UPDATE mail_approvals SET status = 'stale', reason = 'A newer approval replaced it.', updated_at = ? WHERE reply_id = ? AND status = 'approved'").run(t, replyId);
					d.prepare("INSERT INTO mail_approvals (id, reply_id, hash, status, approved_at, updated_at) VALUES (?, ?, ?, 'approved', ?, ?)").run(id, replyId, seenHash, t, t);
				}, d);
			} catch (err) {
				if (/UNIQUE/i.test((err as Error).message)) throw new SendError("This draft was already sent once (or Rozi tried to send it). One approval sends one email. Write a new draft to send again.");
				throw err;
			}
			return id;
		},

		/** Sends the one email an approval allows. Every refusal before Gmail leaves nothing sent. */
		async send(approvalId: string): Promise<{ gmailId: string }> {
			const d = deps.getDb();
			const a = d.prepare("SELECT id, reply_id, hash, status FROM mail_approvals WHERE id = ?").get(approvalId) as { id: string; reply_id: string; hash: string; status: string } | undefined;
			if (!a) throw new SendError("Rozi has no such approval.");
			if (a.status !== "approved") throw new SendError("This approval was already used. One approval sends one email.");
			let o: Outgoing;
			try {
				o = outgoing(a.reply_id);
			} catch (err) {
				finish(a.id, "stale", (err as Error).message);
				throw err;
			}
			if (sendHash(o) !== a.hash) {
				finish(a.id, "stale", "The draft changed after the approval.");
				throw new SendError("The draft changed after you approved it. Read it again, then approve.");
			}
			const blocked = await filterText(o);
			if (blocked.length) {
				finish(a.id, "refused", "The draft filter blocked it.");
				throw new SendError(`Rozi did not send. The draft has ${blocked.join("; ")}. Edit the draft.`);
			}
			// Use up the approval. Only one caller can move it from approved to sending.
			const took = d.prepare("UPDATE mail_approvals SET status = 'sending', updated_at = ? WHERE id = ? AND status = 'approved'").run(now(), a.id);
			if (Number(took.changes) !== 1) throw new SendError("This approval was already used. One approval sends one email.");
			let limit: MailDecision;
			try {
				limit = deps.decide(o.to);
			} catch (err) {
				finish(a.id, "failed", "The send limit check failed, so Rozi did not send.");
				throw err;
			}
			if (!limit.ok) {
				// Nothing left Rozi. The row stays as a record; the owner can approve again later.
				finish(a.id, "refused", `Not sent: ${limit.reason}`);
				log("failed", "Reply not sent: the send limits refused it.");
				throw new SendError(`Rozi did not send. ${limit.reason}`);
			}
			let gmailId: string;
			try {
				const res = await deps.withGmail((g) => g.users.messages.send({ userId: "me", requestBody: { raw: buildRaw(o), threadId: o.threadId } }, { retry: false, timeout: SEND_TIMEOUT_MS }));
				const id = res.data?.id;
				if (typeof id !== "string" || !id) throw new Error("Gmail did not confirm the send.");
				gmailId = id;
			} catch (err) {
				const why = `The send did not finish (${(err as Error).message}). ${UNKNOWN}`;
				finish(a.id, "failed", why);
				log("failed", "Reply send failed or was not confirmed by Gmail.");
				throw new SendError(why);
			}
			inTransaction(() => {
				finish(a.id, "sent", null, gmailId);
				d.prepare("UPDATE mail_replies SET state = 'handled', updated_at = ? WHERE id = ? AND state = 'open'").run(now(), o.replyId);
			}, d);
			log("ok", "Reply sent through Gmail after the owner's approval.");
			return { gmailId };
		},
	};
}

export type SendGate = ReturnType<typeof createSendGate>;
