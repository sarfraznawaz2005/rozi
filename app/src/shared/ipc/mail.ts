import { z } from "zod";
import { defineChannel, NoInput } from "./channels";

/**
 * The Email Inbox page (TASK-157). The view is narrow on purpose: the mail reader (TASK-153) owns the mail tables and
 * fills this list. Until Gmail is linked (TASK-152) the list is empty.
 */
export const MailView = z.object({
	id: z.string(),
	from: z.string(),
	subject: z.string(),
	receivedAt: z.string(),
	/** Plain text made by code. Shown by default. */
	text: z.string(),
	/** The HTML part, or null. Shown only when the owner asks, cleaned, in a sandboxed frame. */
	html: z.string().nullable(),
	/** The Support agent's newest decision (TASK-154), or null when it has not looked at the mail. */
	reply: z
		.object({
			id: z.string(),
			outcome: z.enum(["draft", "elevated"]),
			category: z.string(),
			reasons: z.array(z.string()),
			attack: z.boolean(),
			subject: z.string().nullable(),
			body: z.string().nullable(),
			madeBy: z.string(),
			state: z.enum(["open", "handled", "dismissed"]),
			createdAt: z.string(),
			/** The send gate (TASK-156), for an open draft: the exact recipient, the hash of what is shown, and the filter's blocks. */
			send: z.object({ to: z.string(), hash: z.string(), otherReplyTo: z.boolean(), blocked: z.array(z.string()) }).nullable().default(null),
			/** Why an open draft cannot be sent at all. */
			sendError: z.string().nullable().default(null),
			/** The newest send try of this draft. */
			lastSend: z.object({ status: z.enum(["approved", "sending", "sent", "failed", "refused", "stale"]), reason: z.string().nullable(), at: z.string() }).nullable().default(null),
		})
		.nullable()
		.default(null),
});
export type MailView = z.infer<typeof MailView>;

/** The Gmail link (TASK-038). No secret or token is ever in it. */
export const GmailStatus = z.object({
	clientSet: z.boolean(),
	/** The start of the client ID, for recognition only. */
	clientHint: z.string().nullable(),
	linked: z.boolean(),
	account: z.string().nullable(),
	linkedAt: z.string().nullable(),
	lastOkAt: z.string().nullable(),
	signingIn: z.boolean(),
	problem: z.string().nullable(),
});
export type GmailStatus = z.infer<typeof GmailStatus>;
const GmailResult = z.object({ status: GmailStatus, error: z.string().nullable() });

/** A filtered mail (TASK-153): who, when, the subject and why. Rozi keeps no body for it. */
export const FilteredMail = z.object({
	id: z.string(),
	from: z.string(),
	subject: z.string(),
	receivedAt: z.string(),
	reason: z.string(),
	/** Google's SPF, DKIM and DMARC results, as read from the top Authentication-Results header. */
	checks: z.string(),
});
export type FilteredMail = z.infer<typeof FilteredMail>;
export const MailRun = z.object({ at: z.string(), added: z.number(), filtered: z.number(), error: z.string().nullable() });
export type MailRun = z.infer<typeof MailRun>;
export const MailList = z.object({ linked: z.boolean(), messages: z.array(MailView), filtered: z.array(FilteredMail), lastRun: MailRun.nullable(), running: z.boolean(), supportBusy: z.boolean(), supportProblem: z.string().nullable() });
export type MailList = z.infer<typeof MailList>;

export const mailChannels = {
	list: defineChannel("mail:list", NoInput, MailList),
	/** Reads new mail now (the reader also runs every 5 minutes while Rozi is open). */
	checkNow: defineChannel("mail:check-now", NoInput, MailList),
	/** The Support agent looks at one mail now (also older mail). */
	draft: defineChannel("mail:draft", z.object({ id: z.string().min(1).max(200) }), MailList),
	/** The owner throws a draft away, or says an elevated mail is handled. */
	replyState: defineChannel("mail:reply-state", z.object({ replyId: z.string().min(1).max(100), state: z.enum(["handled", "dismissed"]) }), MailList),
	/** The owner's edit of a draft. It becomes a new draft; an approval of the old text cannot send it. */
	edit: defineChannel("mail:edit", z.object({ replyId: z.string().min(1).max(100), subject: z.string().max(300), body: z.string().max(5000) }), MailList),
	/** Approve and send: one approval of the exact text shown (its hash), then one email. */
	send: defineChannel("mail:send", z.object({ replyId: z.string().min(1).max(100), hash: z.string().regex(/^[0-9a-f]{64}$/) }), MailList),
	gmailStatus: defineChannel("mail:gmail:status", NoInput, GmailStatus),
	/** Typed client ID and secret. The secret is sealed in main and never sent back. */
	gmailSaveClient: defineChannel("mail:gmail:save-client", z.object({ clientId: z.string().max(200), clientSecret: z.string().max(200) }), GmailResult),
	/** Main opens a file picker for the JSON file Google gave; the file is read in main only. */
	gmailPickClientFile: defineChannel("mail:gmail:pick-client-file", NoInput, GmailResult),
	/** Opens Google's page in the browser and waits for the answer (up to 5 minutes). */
	gmailSignIn: defineChannel("mail:gmail:sign-in", NoInput, GmailResult),
	gmailCancel: defineChannel("mail:gmail:cancel", NoInput, GmailStatus),
	/** Uses only the saved sign-in: proves it still works (also after a restart). */
	gmailCheck: defineChannel("mail:gmail:check", NoInput, GmailResult),
	gmailUnlink: defineChannel("mail:gmail:unlink", NoInput, GmailStatus),
	gmailForget: defineChannel("mail:gmail:forget", NoInput, GmailStatus),
};
