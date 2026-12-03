import { readFileSync, statSync } from "node:fs";
import { BrowserWindow, dialog } from "electron";
import { mailChannels } from "@shared/ipc/mail";
import { activity } from "../activity";
import { writeLog } from "../app/logger";
import { openExternalSafe } from "../app/window";
import { repos } from "../db/repos";
import { handle } from "../ipc/register";
import { keystore } from "../security/safe-storage";
import { createGmailLink, GmailError, parseClientFile, type GmailLink } from "./gmail-auth";

/**
 * The app's one Gmail link (TASK-038) and its IPC. Log lines and the Activity Log say what happened, never a client
 * secret, a token or a code. The linked address is the owner's own business address.
 */
let link: GmailLink | null = null;
let fake: { base: string } | null = null;
let fakeOpen: ((url: string) => Promise<boolean>) | null = null;

/** Dev checks only: a local fake Google (token, revoke and Gmail on one 127.0.0.1 server), and an opener for its page. */
export function setTestGoogle(base: string | null, open: ((url: string) => Promise<boolean>) | null = null): void {
	fake = base ? { base } : null;
	fakeOpen = open;
	link = null;
}

export function gmailLink(): GmailLink {
	link ??= createGmailLink({
		settings: repos.settings,
		keystore,
		openUrl: (url) => (fakeOpen ? fakeOpen(url) : openExternalSafe(url)),
		...(fake
			? {
					endpoints: { oauth2AuthBaseUrl: `${fake.base}/auth`, oauth2TokenUrl: `${fake.base}/token`, oauth2RevokeUrl: `${fake.base}/revoke`, tokenInfoUrl: `${fake.base}/tokeninfo` },
					gmailRootUrl: `${fake.base}/`,
				}
			: {}),
	});
	return link;
}

const note = (outcome: "ok" | "failed", summary: string) => activity().add({ actor: "owner", kind: "credential", outcome, summary });
const result = async <T>(fn: () => Promise<T>) => {
	try {
		await fn();
		return { status: gmailLink().status(), error: null };
	} catch (err) {
		return { status: gmailLink().status(), error: err instanceof GmailError ? err.message : `Something went wrong: ${(err as Error).message}` };
	}
};

export function registerGmailIpc(): void {
	handle(mailChannels.gmailStatus, () => gmailLink().status());
	handle(mailChannels.gmailSaveClient, (input) =>
		result(async () => {
			await gmailLink().saveClient(input);
			writeLog("mail", "info", "Gmail client saved (typed)");
			note("ok", "Gmail client saved");
		}),
	);
	handle(mailChannels.gmailPickClientFile, () =>
		result(async () => {
			const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
			const opts = { title: "Pick the client file you downloaded from Google Cloud", properties: ["openFile" as const], filters: [{ name: "Google client file", extensions: ["json"] }] };
			const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
			const file = r.filePaths[0];
			if (r.canceled || !file) return;
			if (statSync(file).size > 64 * 1024) throw new GmailError("This file is too big to be a Google client file.");
			await gmailLink().saveClient(parseClientFile(readFileSync(file, "utf8")));
			writeLog("mail", "info", "Gmail client saved (from file)");
			note("ok", "Gmail client saved from the downloaded file");
		}),
	);
	handle(mailChannels.gmailSignIn, async () => {
		const r = await result(() => gmailLink().signIn());
		writeLog("mail", r.error ? "warn" : "info", r.error ? `Gmail sign-in failed: ${r.error}` : "Gmail linked");
		note(r.error ? "failed" : "ok", r.error ? "Gmail sign-in failed" : `Gmail linked: ${r.status.account ?? "?"}`);
		return r;
	});
	handle(mailChannels.gmailCancel, () => {
		gmailLink().cancel();
		return gmailLink().status();
	});
	handle(mailChannels.gmailCheck, async () => {
		const c = await gmailLink().check();
		writeLog("mail", c.ok ? "info" : "warn", c.ok ? "Gmail check ok" : `Gmail check failed: ${c.error}`);
		return { status: gmailLink().status(), error: c.error };
	});
	handle(mailChannels.gmailUnlink, async () => {
		const s = await gmailLink().unlink();
		writeLog("mail", "info", "Gmail unlinked");
		note("ok", "Gmail unlinked");
		return s;
	});
	handle(mailChannels.gmailForget, async () => {
		const s = await gmailLink().forgetAll();
		writeLog("mail", "info", "Gmail client and link removed");
		note("ok", "Gmail client and link removed");
		return s;
	});
}
