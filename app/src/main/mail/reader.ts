import type { gmail_v1 } from "@googleapis/gmail";
import type { Db } from "../db/connection";
import { readMessage } from "./parse";

/**
 * The mail reader (TASK-153). Reads new mail in the Gmail inbox (label INBOX, so spam and trash are never read), only
 * from the last FIRST_DAYS days, and at most MAX_NEW_PER_RUN new messages per run (the next run reads the rest).
 * Attachments are never downloaded. Gmail is not changed (read-only scope). No AI.
 */
export const FIRST_DAYS = 14;
export const MAX_NEW_PER_RUN = 50;
const MAX_LIST_PAGES = 4;
const CALL = { timeout: 20_000, retry: false } as const;

export interface ReaderResult {
	at: string;
	added: number;
	filtered: number;
	error: string | null;
}

export function createMailReader(deps: { getDb: () => Db; withGmail: <T>(fn: (g: gmail_v1.Gmail) => Promise<T>) => Promise<T>; now?: () => Date }) {
	const now = () => deps.now?.() ?? new Date();
	return {
		async run(): Promise<ReaderResult> {
			const d = deps.getDb();
			const known = d.prepare("SELECT 1 AS x FROM mail_messages WHERE id = ?");
			const insert = d.prepare(
				`INSERT OR IGNORE INTO mail_messages (id, thread_id, message_id, from_addr, from_name, reply_to, subject, received_at, text, html, status, filter_reason, auto_reply, spf, dkim, dmarc, fetched_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			let added = 0;
			let filtered = 0;
			try {
				await deps.withGmail(async (g) => {
					const fresh: string[] = [];
					let pageToken: string | undefined;
					for (let page = 0; page < MAX_LIST_PAGES && fresh.length < MAX_NEW_PER_RUN; page++) {
						const r = await g.users.messages.list({ userId: "me", labelIds: ["INBOX"], q: `newer_than:${FIRST_DAYS}d`, maxResults: 100, ...(pageToken ? { pageToken } : {}) }, CALL);
						for (const m of r.data.messages ?? []) if (m.id && !known.get(m.id) && fresh.length < MAX_NEW_PER_RUN) fresh.push(m.id);
						pageToken = r.data.nextPageToken ?? undefined;
						if (!pageToken) break;
					}
					for (const id of fresh) {
						const r = await g.users.messages.get({ userId: "me", id, format: "full" }, CALL);
						const m = readMessage(r.data);
						const res = insert.run(m.id, m.threadId, m.messageId, m.fromAddr, m.fromName, m.replyTo, m.subject, m.receivedAt, m.text, m.html, m.status, m.filterReason, m.autoReply ? 1 : 0, m.spf, m.dkim, m.dmarc, now().toISOString());
						if (Number(res.changes) === 1) {
							if (m.status === "ok") added++;
							else filtered++;
						}
					}
				});
				return { at: now().toISOString(), added, filtered, error: null };
			} catch (err) {
				return { at: now().toISOString(), added, filtered, error: (err as Error).message };
			}
		},
	};
}

export type MailReader = ReturnType<typeof createMailReader>;
