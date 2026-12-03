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

export const mailChannels = {
	list: defineChannel("mail:list", NoInput, z.object({ linked: z.boolean(), messages: z.array(MailView) })),
};
