import { mailChannels, type MailView } from "@shared/ipc/mail";
import { htmlToText } from "@shared/mail/text";
import { handle } from "../ipc/register";
import { gmailLink, registerGmailIpc } from "./gmail";

/**
 * The Email Inbox list (TASK-157). The mail reader (TASK-153) will fill it from the mail tables; until Gmail is
 * linked (TASK-152) it is empty. Tests add sample mail through a test hook only.
 */
const testMessages: MailView[] = [];
export function addTestMail(m: Omit<MailView, "text"> & { text: string | null }): void {
	testMessages.unshift({ ...m, text: m.text?.trim() ? m.text : m.html ? htmlToText(m.html) : "" });
}
export function registerMailIpc(): void {
	handle(mailChannels.list, () => ({ linked: gmailLink().status().linked, messages: [...testMessages] }));
	registerGmailIpc();
}
