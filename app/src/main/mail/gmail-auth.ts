import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gmail as gmailApi, type gmail_v1 } from "@googleapis/gmail";
import { CodeChallengeMethod, OAuth2Client, type OAuth2ClientOptions } from "google-auth-library";
import type { GmailStatus } from "@shared/ipc/mail";
import type { Keystore } from "../security/keystore";

/**
 * The Gmail link (TASK-038, PLAN section 7a). The owner's own Google Cloud project and Desktop client. Sign-in is the
 * loopback flow with PKCE (S256): Rozi listens on 127.0.0.1 on a free port for one answer, opens Google's page in the
 * system browser, and swaps the code for tokens. Only `gmail.readonly` and `gmail.send` are asked for.
 *
 * Stored (settings table): the client ID in plain text; the client secret and the refresh token sealed (safeStorage).
 * The access token is kept in memory only. Backups remove both sealed values (db/backup.ts). The renderer never gets
 * a secret or a token. Nothing here reads or sends mail: the reader (TASK-153) and the send gate (TASK-156) come later.
 */

export const GMAIL_SCOPES = ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.send"] as const;
const SCOPE_NAMES: Record<string, string> = { [GMAIL_SCOPES[0]]: "Read your email", [GMAIL_SCOPES[1]]: "Send email on your behalf" };
export const K = {
	clientId: "gmail.clientId",
	clientSecret: "gmail.clientSecret",
	refreshToken: "gmail.refreshToken",
	account: "gmail.account",
	linkedAt: "gmail.linkedAt",
	lastOkAt: "gmail.lastOkAt",
} as const;
/** The form of a Google OAuth client ID. */
export const CLIENT_ID_RE = /^\d{6,20}-[a-z0-9]{16,64}\.apps\.googleusercontent\.com$/;
export const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const CALL_TIMEOUT_MS = 20_000;
const BAD_PORTS = new Set([1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);

export class GmailError extends Error {}

export interface GmailDeps {
	settings: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void; remove(key: string): boolean };
	keystore: Pick<Keystore, "seal" | "open">;
	/** Opens Google's sign-in page in the system browser. False: the owner did not open it. */
	openUrl(url: string): Promise<boolean>;
	/** Tests and dev checks: a local fake Google. */
	endpoints?: OAuth2ClientOptions["endpoints"];
	gmailRootUrl?: string;
	now?: () => Date;
	timeoutMs?: number;
}

const b64 = { to: (u: Uint8Array) => Buffer.from(u).toString("base64"), from: (s: string) => new Uint8Array(Buffer.from(s, "base64")) };

/** Reads the JSON file Google gives for a Desktop client. Only the "installed" form is a Desktop client. */
export function parseClientFile(text: string): { clientId: string; clientSecret: string } {
	let j: unknown;
	try {
		j = JSON.parse(text);
	} catch {
		throw new GmailError("This file is not a Google client file (it is not JSON).");
	}
	const o = (j ?? {}) as { installed?: { client_id?: unknown; client_secret?: unknown }; web?: unknown };
	if (!o.installed && o.web) throw new GmailError('This client is the "Web application" type. In Google Cloud, make a "Desktop app" client and use its file.');
	const id = typeof o.installed?.client_id === "string" ? o.installed.client_id.trim() : "";
	const secret = typeof o.installed?.client_secret === "string" ? o.installed.client_secret.trim() : "";
	if (!CLIENT_ID_RE.test(id) || !secret) throw new GmailError("This file has no Desktop client ID and secret. Download the JSON file of the Desktop client again.");
	return { clientId: id, clientSecret: secret };
}

/** Only Google's short error codes are shown, never other text from the request. */
const codeOf = (v: string | null) => (v && /^[a-z_]{1,40}$/.test(v) ? v : "unknown");
const sameText = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const HTML = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" };
const PAGE = (text: string) =>
	`<!doctype html><meta charset="utf-8"><title>Rozi</title><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;line-height:1.5"><h1>Rozi</h1><p>${text}</p></body>`;

function googleCode(err: unknown): string {
	const e = err as { response?: { data?: { error?: unknown } }; message?: unknown };
	const c = e?.response?.data?.error;
	if (typeof c === "string") return c;
	const m = typeof e?.message === "string" ? e.message : "";
	return /invalid_grant/.test(m) ? "invalid_grant" : /invalid_client/.test(m) ? "invalid_client" : /unauthorized_client/.test(m) ? "unauthorized_client" : "";
}

/** Google's answer when the Gmail API is not turned on in the owner's project (seen 2026-12-04). */
const apiOff = (err: unknown) => {
	const e = err as { response?: { data?: unknown }; message?: unknown };
	const text = `${typeof e?.message === "string" ? e.message : ""} ${JSON.stringify(e?.response?.data ?? "")}`;
	return /SERVICE_DISABLED|accessNotConfigured|has not been used in project|is disabled/.test(text);
};
export const API_OFF =
	"The Gmail API is off in your Google Cloud project. Open console.cloud.google.com/apis/library/gmail.googleapis.com, check that the project at the top is the right one, click Enable, wait 3 minutes, then try again.";

export function createGmailLink(deps: GmailDeps) {
	const now = () => deps.now?.() ?? new Date();
	let cancelPending: (() => void) | null = null;
	let problem: string | null = null;

	const clientId = () => deps.settings.get<string>(K.clientId) ?? "";
	async function secret(name: string): Promise<string> {
		const sealed = deps.settings.get<string>(name);
		if (!sealed) return "";
		try {
			return await deps.keystore.open(b64.from(sealed));
		} catch {
			throw new GmailError("Rozi could not open its saved Gmail sign-in. This can happen after a Windows account change. Link Gmail again.");
		}
	}
	const client = async (redirectUri?: string) =>
		new OAuth2Client({ clientId: clientId(), clientSecret: await secret(K.clientSecret), ...(redirectUri ? { redirectUri } : {}), ...(deps.endpoints ? { endpoints: deps.endpoints } : {}) });

	function status(): GmailStatus {
		const id = clientId();
		return {
			clientSet: !!id && !!deps.settings.get<string>(K.clientSecret),
			clientHint: id ? `${(id.split("-")[0] ?? "").slice(0, 4)}…apps.googleusercontent.com` : null,
			linked: !!deps.settings.get<string>(K.refreshToken),
			account: deps.settings.get<string>(K.account) ?? null,
			linkedAt: deps.settings.get<string>(K.linkedAt) ?? null,
			lastOkAt: deps.settings.get<string>(K.lastOkAt) ?? null,
			signingIn: !!cancelPending,
			problem,
		};
	}

	function forgetToken(): void {
		deps.settings.remove(K.refreshToken);
		deps.settings.remove(K.account);
		deps.settings.remove(K.linkedAt);
		deps.settings.remove(K.lastOkAt);
	}

	/** The linked address, read with the given client. `users.getProfile` works with gmail.readonly. */
	async function profile(c: OAuth2Client): Promise<string> {
		const g = gmailApi({ version: "v1", auth: c, ...(deps.gmailRootUrl ? { rootUrl: deps.gmailRootUrl } : {}) });
		const r = await g.users.getProfile({ userId: "me" }, { timeout: CALL_TIMEOUT_MS, retry: false }).catch((err: unknown) => {
			if (apiOff(err)) throw new GmailError(API_OFF);
			throw err;
		});
		const email = r.data.emailAddress;
		if (!email) throw new GmailError("Gmail did not say which account is linked.");
		return email;
	}

	/**
	 * Runs `fn` with a Gmail client made from the saved refresh token only. Google may send a new refresh token; the
	 * newest is kept. Errors become plain GmailErrors and set `problem`: an ended access (invalid_grant) or a token
	 * Windows cannot open unlinks; the Gmail API being off is named. A call that works clears `problem`.
	 */
	async function withGmail<T>(fn: (g: gmail_v1.Gmail, c: OAuth2Client) => Promise<T>): Promise<T> {
		let token: string;
		try {
			token = await secret(K.refreshToken);
		} catch (err) {
			forgetToken();
			problem = (err as Error).message;
			throw new GmailError(problem);
		}
		if (!token) throw new GmailError("Gmail is not linked.");
		const c = await client();
		c.setCredentials({ refresh_token: token });
		c.on("tokens", (t) => {
			if (t.refresh_token && t.refresh_token !== token) void deps.keystore.seal(t.refresh_token).then((x) => deps.settings.set(K.refreshToken, b64.to(x)));
		});
		const g = gmailApi({ version: "v1", auth: c, ...(deps.gmailRootUrl ? { rootUrl: deps.gmailRootUrl } : {}) });
		try {
			const r = await fn(g, c);
			deps.settings.set(K.lastOkAt, now().toISOString());
			problem = null;
			return r;
		} catch (err) {
			const gc = googleCode(err);
			if (gc === "invalid_grant") {
				forgetToken();
				problem = "Google ended Rozi's access to Gmail (the sign-in was removed or ran out). Click Link Gmail to sign in again.";
			} else if (gc === "invalid_client" || gc === "unauthorized_client") {
				problem = "Google did not accept the client ID or secret. Check them in Google Cloud (Clients) and save them again.";
			} else if (err instanceof GmailError) {
				problem = err.message;
			} else if (apiOff(err)) {
				problem = API_OFF;
			} else {
				problem = `Gmail could not be reached${gc ? ` (${gc})` : ""}. Check the internet connection and try again.`;
			}
			throw new GmailError(problem);
		}
	}

	return {
		status,

		/** Saves the Desktop client. A new client ends the old link (its token belongs to the old client). */
		async saveClient(input: { clientId: string; clientSecret: string }): Promise<GmailStatus> {
			const id = input.clientId.trim();
			const sec = input.clientSecret.trim();
			if (!CLIENT_ID_RE.test(id)) throw new GmailError("The client ID must end with .apps.googleusercontent.com. Copy it from Google Cloud (Clients).");
			if (sec.length < 10 || /\s/.test(sec)) throw new GmailError("The client secret looks wrong. Copy it again from the file you downloaded.");
			if (id !== clientId()) forgetToken();
			deps.settings.set(K.clientId, id);
			deps.settings.set(K.clientSecret, b64.to(await deps.keystore.seal(sec)));
			problem = null;
			return status();
		},

		/** Removes the client, the token and the account from Rozi. Revokes the token first when it can. */
		async forgetAll(): Promise<GmailStatus> {
			await this.unlink();
			deps.settings.remove(K.clientId);
			deps.settings.remove(K.clientSecret);
			problem = null;
			return status();
		},

		cancel(): void {
			cancelPending?.();
		},

		/** The loopback sign-in with PKCE. Resolves when Google answered and the token is saved. */
		async signIn(): Promise<GmailStatus> {
			if (!status().clientSet) throw new GmailError("Add the Desktop client first (client ID and secret).");
			cancelPending?.();
			const server = createServer();
			// Browsers refuse some ports ("bad ports", Fetch standard). The browser could not come back on one of them.
			for (let i = 0; ; i++) {
				await new Promise<void>((ok, fail) => {
					server.once("error", fail);
					server.listen(0, "127.0.0.1", () => ok());
				});
				if (!BAD_PORTS.has((server.address() as AddressInfo).port) || i >= 20) break;
				await new Promise<void>((ok) => server.close(() => ok()));
			}
			const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
			try {
				const c = await client(redirectUri);
				const { codeVerifier, codeChallenge } = await c.generateCodeVerifierAsync();
				const state = randomBytes(32).toString("base64url");
				const url = c.generateAuthUrl({
					access_type: "offline",
					prompt: "consent",
					scope: [...GMAIL_SCOPES],
					state,
					code_challenge_method: CodeChallengeMethod.S256,
					code_challenge: codeChallenge,
				});
				const code = await new Promise<string>((resolve, reject) => {
					let finished = false;
					const finish = (fn: () => void) => {
						if (finished) return;
						finished = true;
						clearTimeout(timer);
						fn();
					};
					const timer = setTimeout(() => finish(() => reject(new GmailError("Google did not answer in 5 minutes. Click Link Gmail to try again."))), deps.timeoutMs ?? SIGN_IN_TIMEOUT_MS);
					cancelPending = () => finish(() => reject(new GmailError("The sign-in was stopped.")));
					// One answer: only GET / with the right state counts. The page never repeats text from the request.
					server.on("request", (req, res) => {
						const u = new URL(req.url ?? "/", redirectUri);
						if (finished || req.method !== "GET" || u.pathname !== "/") {
							res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
							return;
						}
						if (!sameText(u.searchParams.get("state") ?? "", state)) {
							res.writeHead(400, HTML).end(PAGE("This answer is not from Rozi's sign-in. Close this tab."));
							return;
						}
						const got = u.searchParams.get("code");
						const err = u.searchParams.get("error");
						if (err || !got) {
							res.writeHead(200, HTML).end(PAGE("The sign-in did not finish. Close this tab and go back to Rozi."));
							const gc = codeOf(err);
							finish(() => reject(new GmailError(gc === "access_denied" ? "You cancelled the Google sign-in. Click Link Gmail to try again." : `Google refused the sign-in (${gc}).`)));
							return;
						}
						res.writeHead(200, HTML).end(PAGE("Rozi got Google's answer. You can close this tab and go back to Rozi."));
						finish(() => resolve(got));
					});
					deps.openUrl(url).then(
						(opened) => {
							if (!opened) finish(() => reject(new GmailError("The Google sign-in page was not opened.")));
						},
						(e: Error) => finish(() => reject(new GmailError(`The browser could not be opened: ${e.message}`))),
					);
				});
				// Google answered: from here the sign-in cannot be stopped, only finished or failed.
				cancelPending = null;
				let tokens;
				try {
					({ tokens } = await c.getToken({ code, codeVerifier, redirect_uri: redirectUri }));
				} catch (err) {
					const gc = googleCode(err);
					throw new GmailError(
						gc === "invalid_client" || gc === "unauthorized_client"
							? "Google did not accept the client ID or secret. Check them in Google Cloud (Clients) and save them again."
							: `Google did not finish the sign-in${gc ? ` (${gc})` : ""}. Click Link Gmail to try again.`,
					);
				}
				if (!tokens.refresh_token) throw new GmailError("Google gave no lasting sign-in. Click Link Gmail to try again.");
				const granted = new Set((tokens.scope ?? "").split(/\s+/).filter(Boolean));
				const missing = GMAIL_SCOPES.filter((s) => !granted.has(s));
				if (missing.length) {
					await c.revokeToken(tokens.refresh_token).catch(() => undefined);
					throw new GmailError(`You did not allow: ${missing.map((s) => SCOPE_NAMES[s]).join(", ")}. Click Link Gmail again and tick both boxes.`);
				}
				c.setCredentials(tokens);
				const refresh = tokens.refresh_token;
				const email = await profile(c).catch(async (err: unknown) => {
					// The link is not saved, so the token Google just gave is of no use: end it.
					await c.revokeToken(refresh).catch(() => undefined);
					throw err;
				});
				deps.settings.set(K.refreshToken, b64.to(await deps.keystore.seal(tokens.refresh_token)));
				deps.settings.set(K.account, email);
				deps.settings.set(K.linkedAt, now().toISOString());
				deps.settings.set(K.lastOkAt, now().toISOString());
				problem = null;
				return status();
			} catch (err) {
				problem = err instanceof GmailError ? err.message : `The Gmail sign-in failed: ${(err as Error).message}`;
				throw err instanceof GmailError ? err : new GmailError(problem);
			} finally {
				cancelPending = null;
				server.close();
				server.closeAllConnections();
			}
		},

		/**
		 * Uses only the saved refresh token: gets a new access token and reads the linked address. This is the proof
		 * that the link survives a restart. When Google ended the access (invalid_grant), the token is removed.
		 */
		async check(): Promise<{ ok: boolean; account: string | null; error: string | null }> {
			try {
				const email = await withGmail((_g, c) => profile(c));
				deps.settings.set(K.account, email);
				return { ok: true, account: email, error: null };
			} catch (err) {
				return { ok: false, account: null, error: (err as Error).message };
			}
		},

		/** The one way other mail code reaches Gmail (the reader, TASK-153). Same token rules as `check`. */
		withGmail,

		/** Ends the link: asks Google to revoke the token (best effort), then removes it from Rozi. The client stays. */
		async unlink(): Promise<GmailStatus> {
			cancelPending?.();
			let token = "";
			try {
				token = await secret(K.refreshToken);
			} catch {
				/* a token Rozi cannot open cannot be revoked; it is removed below */
			}
			if (token) {
				const c = await client().catch(() => null);
				await c?.revokeToken(token).catch(() => undefined);
			}
			forgetToken();
			problem = null;
			return status();
		},
	};

}

export type GmailLink = ReturnType<typeof createGmailLink>;
