import { app, powerMonitor } from "electron";
import { type FilteredMail, type MailList, mailChannels, type MailView } from "@shared/ipc/mail";
import { htmlToText } from "@shared/mail/text";
import { writeLog } from "../app/logger";
import { db } from "../db/connection";
import { handle } from "../ipc/register";
import { gmailLink, registerGmailIpc } from "./gmail";
import { FILTER_TEXT, type FilterReason } from "./parse";
import { createMailReader, type ReaderResult } from "./reader";
import { createMailLimits } from "./limits";
import { createSendGate, type SendGate } from "./send";
import { activity } from "../activity";
import { decideNew, decideNow, editReply, setReplyState, supportAgent, supportBusy, supportProblem } from "../support";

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

let gate: SendGate | null = null;
/** The send gate (TASK-156), wired to the Gmail link, the send limits and the activity log. Logs hold no address or text. */
function sendGate(): SendGate {
	const log = (outcome: "ok" | "failed", summary: string) => activity().add({ actor: "owner", kind: "answer", outcome, summary });
	gate ??= createSendGate({
		getDb: db,
		withGmail: (fn) => gmailLink().withGmail((g) => fn(g)),
		decide: (to) => createMailLimits({ getDb: db, log }).decide(to),
		allowedLinks: () => (db().prepare("SELECT store_url FROM listings WHERE status = 'live' AND store_url IS NOT NULL").all() as { store_url: string }[]).map((r) => r.store_url),
		log,
	});
	return gate;
}

async function list(): Promise<MailList> {
	const d = db();
	const ok = d.prepare("SELECT id, from_addr, from_name, subject, received_at, text, html FROM mail_messages WHERE status = 'ok' ORDER BY received_at DESC LIMIT ?").all(LIST_MAX) as Record<string, string | null | undefined>[];
	const bad = d.prepare("SELECT id, from_addr, from_name, subject, received_at, filter_reason, spf, dkim, dmarc FROM mail_messages WHERE status = 'filtered' ORDER BY received_at DESC LIMIT ?").all(LIST_MAX) as Record<string, string | null | undefined>[];
	const replies = supportAgent().latest(ok.map((r) => String(r.id)));
	const g = sendGate();
	const sendInfo = new Map<string, Awaited<ReturnType<SendGate["view"]>>>();
	for (const rep of replies.values()) if (rep.outcome === "draft") sendInfo.set(rep.id, rep.state === "open" ? await g.view(rep.id) : { view: null, error: null, last: g.last(rep.id) });
	const messages: MailView[] = ok.map((r) => {
		const rep = replies.get(String(r.id));
		const si = rep ? sendInfo.get(rep.id) : undefined;
		return {
			id: String(r.id),
			from: shown(r.from_name, String(r.from_addr)),
			subject: String(r.subject),
			receivedAt: String(r.received_at),
			text: String(r.text),
			html: r.html ?? null,
			reply: rep ? { id: rep.id, outcome: rep.outcome, category: rep.category, reasons: rep.reasons, attack: rep.attack, subject: rep.subject, body: rep.body, madeBy: rep.madeBy, state: rep.state, createdAt: rep.createdAt, send: si?.view ? { to: si.view.to, hash: si.view.hash, otherReplyTo: si.view.otherReplyTo, blocked: si.view.blocked } : null, sendError: si?.error ?? null, lastSend: si?.last ?? null } : null,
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
	const lost = sendGate().recover();
	if (lost) writeLog("mail", "warn", `${lost} reply send(s) did not finish before Rozi stopped; marked failed, not sent again`);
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
	handle(mailChannels.edit, async ({ replyId, subject, body }) => {
		editReply(replyId, subject, body);
		return list();
	});
	handle(mailChannels.send, async ({ replyId, hash }) => {
		// Gmail must be linked before the approval is stored: else the approval would be used up for nothing.
		if (!gmailLink().status().linked) throw new Error("Gmail is not linked. Link Gmail on this page, then send.");
		const g = sendGate();
		await g.send(g.approve(replyId, hash));
		setReplyState(replyId, null);
		return list();
	});
	registerGmailIpc();
}
