import { app, powerMonitor } from "electron";
import { type FilteredMail, type MailList, mailChannels, type MailView } from "@shared/ipc/mail";
import { htmlToText } from "@shared/mail/text";
import { writeLog } from "../app/logger";
import { db } from "../db/connection";
import { handle } from "../ipc/register";
import { gmailLink, registerGmailIpc } from "./gmail";
import { FILTER_TEXT, type FilterReason } from "./parse";
import { createMailReader, type ReaderResult } from "./reader";
import { decideNew, decideNow, setReplyState, supportAgent, supportBusy, supportProblem } from "../support";

/**
 * The Email Inbox list (TASK-157) and the scheduled mail reader (TASK-153). The reader runs 15 s after start, every
 * 5 minutes while Rozi runs, when the PC wakes, and on "Check now"; one run at a time, and only when Gmail is linked.
 * Logs hold counts only, never a sender, a subject or a body. Tests add sample mail through a test hook only.
 */
export const READ_EVERY_MS = 5 * 60_000;
const LIST_MAX = 200;

const testMessages: MailView[] = [];
export function addTestMail(m: Omit<MailView, "text" | "reply"> & { text: string | null }): void {
	testMessages.unshift({ ...m, text: m.text?.trim() ? m.text : m.html ? htmlToText(m.html) : "", reply: null });
}

let lastRun: ReaderResult | null = null;
let running: Promise<ReaderResult> | null = null;
let timer: NodeJS.Timeout | null = null;

const shown = (name: string | null | undefined, addr: string) => (name ? `${name} <${addr}>` : addr);

function list(): MailList {
	const d = db();
	const ok = d.prepare("SELECT id, from_addr, from_name, subject, received_at, text, html FROM mail_messages WHERE status = 'ok' ORDER BY received_at DESC LIMIT ?").all(LIST_MAX) as Record<string, string | null | undefined>[];
	const bad = d.prepare("SELECT id, from_addr, from_name, subject, received_at, filter_reason, spf, dkim, dmarc FROM mail_messages WHERE status = 'filtered' ORDER BY received_at DESC LIMIT ?").all(LIST_MAX) as Record<string, string | null | undefined>[];
	const replies = supportAgent().latest(ok.map((r) => String(r.id)));
	const messages: MailView[] = ok.map((r) => {
		const rep = replies.get(String(r.id));
		return {
			id: String(r.id),
			from: shown(r.from_name, String(r.from_addr)),
			subject: String(r.subject),
			receivedAt: String(r.received_at),
			text: String(r.text),
			html: r.html ?? null,
			reply: rep ? { id: rep.id, outcome: rep.outcome, category: rep.category, reasons: rep.reasons, attack: rep.attack, subject: rep.subject, body: rep.body, madeBy: rep.madeBy, state: rep.state, createdAt: rep.createdAt } : null,
		};
	});
	const filtered: FilteredMail[] = bad.map((r) => ({
		id: String(r.id),
		from: shown(r.from_name, String(r.from_addr)),
		subject: String(r.subject),
		receivedAt: String(r.received_at),
		reason: FILTER_TEXT[r.filter_reason as FilterReason] ?? String(r.filter_reason),
		checks: `SPF ${r.spf ?? "none"}, DKIM ${r.dkim ?? "none"}, DMARC ${r.dmarc ?? "none"}`,
	}));
	return { linked: gmailLink().status().linked, messages: [...testMessages, ...messages], filtered, lastRun, running: !!running, supportBusy: supportBusy(), supportProblem: supportProblem() };
}

/** One reader run. A second call while one runs gets the same run. */
export function readMailNow(why: string): Promise<ReaderResult> {
	if (running) return running;
	if (!gmailLink().status().linked) return Promise.resolve((lastRun = { at: new Date().toISOString(), added: 0, filtered: 0, error: "Gmail is not linked." }));
	const link = gmailLink();
	const reader = createMailReader({ getDb: db, withGmail: (fn) => link.withGmail((g) => fn(g)) });
	running = reader
		.run()
		.then((r) => {
			lastRun = r;
			writeLog("mail", r.error ? "warn" : "info", `mail read (${why}): ${r.added} new, ${r.filtered} filtered${r.error ? `; ${r.error}` : ""}`);
			// The Support agent looks at new ok mail (it also picks up mail a stopped batch left).
			if (!r.error) void decideNew();
			return r;
		})
		.finally(() => {
			running = null;
		});
	return running;
}

/** Starts the reader. Call once, after the database is open. */
export function startMailReader(): void {
	if (timer) return;
	// Dev checks only: the check script clicks "Check now" itself. The installed app ignores this.
	if (!app.isPackaged && process.env.ROZI_TEST_NO_MAIL_TIMER === "1") return;
	const tick = (why: string) => {
		if (gmailLink().status().linked) void readMailNow(why);
	};
	setTimeout(() => tick("launch"), 15_000);
	timer = setInterval(() => tick("every 5 minutes"), READ_EVERY_MS);
	powerMonitor.on("resume", () => tick("resume"));
}

export function stopMailReader(): void {
	if (timer) clearInterval(timer);
	timer = null;
}

export function registerMailIpc(): void {
	handle(mailChannels.list, () => list());
	handle(mailChannels.checkNow, async () => {
		await readMailNow("check now");
		return list();
	});
	handle(mailChannels.draft, async ({ id }) => {
		await decideNow(id);
		return list();
	});
	handle(mailChannels.replyState, ({ replyId, state }) => {
		setReplyState(replyId, state);
		return list();
	});
	registerGmailIpc();
}
