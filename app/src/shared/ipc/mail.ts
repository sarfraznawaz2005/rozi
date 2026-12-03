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

export const mailChannels = {
	list: defineChannel("mail:list", NoInput, z.object({ linked: z.boolean(), messages: z.array(MailView) })),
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
