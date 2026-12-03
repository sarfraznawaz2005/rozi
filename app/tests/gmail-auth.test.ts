import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGmailLink, GMAIL_SCOPES, K, parseClientFile } from "../src/main/mail/gmail-auth";
import { createKeystore, type Sealer } from "../src/main/security/keystore";

/**
 * TASK-038: the Gmail loopback sign-in with PKCE, against a fake Google on 127.0.0.1. No real Google is reached.
 * The fake checks what the real one checks: the PKCE verifier against the challenge, the redirect address, the code.
 */
const CLIENT_ID = "123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com";
const SECRET = "GOCSPX-test-secret-value";
const sealer: Sealer = {
	available: async () => true,
	seal: async (plain) => new Uint8Array(Buffer.from(`SEALED:${plain}`)),
	open: async (sealed) => Buffer.from(sealed).toString("utf8").replace(/^SEALED:/, ""),
};
const keystore = createKeystore(sealer);

function settingsStore() {
	const m = new Map<string, unknown>();
	return { m, get: <T,>(k: string) => m.get(k) as T | undefined, set: (k: string, v: unknown) => void m.set(k, v), remove: (k: string) => m.delete(k) };
}

interface Fake {
	base: string;
	server: Server;
	challenge: string;
	redirect: string;
	refresh: string | null;
	revoked: string[];
	scope: string;
	calls: string[];
	apiOff?: boolean;
}
let fake: Fake;

beforeEach(async () => {
	const f = { challenge: "", redirect: "", refresh: null, revoked: [], scope: GMAIL_SCOPES.join(" "), calls: [] } as unknown as Fake;
	f.server = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const u = new URL(req.url ?? "/", "http://x");
			const form = new URLSearchParams(body);
			f.calls.push(`${req.method} ${u.pathname}`);
			const json = (code: number, o: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(o));
			if (u.pathname === "/token") {
				if (form.get("client_id") !== CLIENT_ID || form.get("client_secret") !== SECRET) return json(401, { error: "invalid_client" });
				if (form.get("grant_type") === "authorization_code") {
					const verifier = form.get("code_verifier") ?? "";
					const ok = createHash("sha256").update(verifier).digest("base64url") === f.challenge;
					if (form.get("code") !== "good-code" || !ok || form.get("redirect_uri") !== f.redirect) return json(400, { error: "invalid_grant" });
					f.refresh = `refresh-${f.calls.length}`;
					return json(200, { access_token: "access-1", refresh_token: f.refresh, scope: f.scope, expires_in: 3599, token_type: "Bearer" });
				}
				if (form.get("grant_type") === "refresh_token") {
					if (!f.refresh || form.get("refresh_token") !== f.refresh || f.revoked.includes(f.refresh)) return json(400, { error: "invalid_grant" });
					return json(200, { access_token: "access-2", scope: f.scope, expires_in: 3599, token_type: "Bearer" });
				}
			}
			if (u.pathname === "/revoke") {
				f.revoked.push(form.get("token") ?? u.searchParams.get("token") ?? "");
				return json(200, {});
			}
			if (u.pathname === "/gmail/v1/users/me/profile") {
				if (!/^Bearer access-[12]$/.test(req.headers.authorization ?? "")) return json(401, { error: { code: 401 } });
				if (f.apiOff)
					return json(403, { error: { code: 403, message: "Gmail API has not been used in project 1 before or it is disabled.", status: "PERMISSION_DENIED", details: [{ reason: "SERVICE_DISABLED" }] } });
				return json(200, { emailAddress: "owner.business@example.com", messagesTotal: 1 });
			}
			json(404, {});
		});
	});
	await new Promise<void>((ok) => f.server.listen(0, "127.0.0.1", () => ok()));
	f.base = `http://127.0.0.1:${(f.server.address() as AddressInfo).port}`;
	fake = f;
});
afterEach(() => {
	fake.server.closeAllConnections();
	fake.server.close();
});

type Answer = "ok" | "wrong-state-then-ok" | "denied" | "none";
function makeLink(settings = settingsStore(), answer: Answer = "ok", seen: { url?: URL } = {}) {
	const link = createGmailLink({
		settings,
		keystore,
		endpoints: { oauth2AuthBaseUrl: `${fake.base}/auth`, oauth2TokenUrl: `${fake.base}/token`, oauth2RevokeUrl: `${fake.base}/revoke`, tokenInfoUrl: `${fake.base}/tokeninfo` },
		gmailRootUrl: `${fake.base}/`,
		timeoutMs: 1500,
		// The "browser": reads Google's page address, then Google sends the browser back to Rozi's loopback address.
		openUrl: async (raw) => {
			const url = new URL(raw);
			seen.url = url;
			fake.challenge = url.searchParams.get("code_challenge") ?? "";
			fake.redirect = url.searchParams.get("redirect_uri") ?? "";
			const state = url.searchParams.get("state") ?? "";
			const back = (q: string) => fetch(`${fake.redirect}/?${q}`).then((r) => r.status);
			if (answer === "none") return true;
			setTimeout(async () => {
				if (answer === "wrong-state-then-ok") expect(await back(`code=good-code&state=not-${state}`)).toBe(400);
				await back(answer === "denied" ? `error=access_denied&state=${encodeURIComponent(state)}` : `code=good-code&state=${encodeURIComponent(state)}`);
			}, 10);
			return true;
		},
	});
	return { link, settings };
}

describe("Gmail sign-in (TASK-038)", () => {
	it("signs in with PKCE on 127.0.0.1, keeps only sealed secrets, and works again after a restart from the saved token alone", async () => {
		const seen: { url?: URL } = {};
		const { link, settings } = makeLink(undefined, "wrong-state-then-ok", seen);
		await link.saveClient({ clientId: CLIENT_ID, clientSecret: SECRET });
		const s = await link.signIn();
		expect(s).toMatchObject({ linked: true, account: "owner.business@example.com", signingIn: false, problem: null });
		const q = seen.url!.searchParams;
		expect(q.get("code_challenge_method")).toBe("S256");
		expect(q.get("access_type")).toBe("offline");
		expect(q.get("prompt")).toBe("consent");
		expect(q.get("scope")!.split(" ").sort()).toEqual([...GMAIL_SCOPES].sort());
		expect(q.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
		expect(q.get("state")!.length).toBeGreaterThanOrEqual(40);
		// Secrets are sealed; the access token is not stored at all.
		expect(String(settings.m.get(K.clientSecret))).not.toContain(SECRET);
		expect(Buffer.from(String(settings.m.get(K.refreshToken)), "base64").toString()).toBe(`SEALED:${fake.refresh}`);
		expect([...settings.m.values()].join(" ")).not.toContain("access-1");
		// The loopback listener is closed after the answer.
		await expect(fetch(q.get("redirect_uri")!)).rejects.toThrow();
		// "Restart": a new link object with the same stored settings. Only the refresh token is used.
		const again = makeLink(settings).link;
		expect(again.status().linked).toBe(true);
		const c = await again.check();
		expect(c).toEqual({ ok: true, account: "owner.business@example.com", error: null });
		expect(fake.calls.filter((x) => x === "POST /token")).toHaveLength(2);
	});

	it("refuses a sign-in where one permission was not ticked, and revokes what Google gave", async () => {
		fake.scope = GMAIL_SCOPES[0];
		const { link } = makeLink();
		await link.saveClient({ clientId: CLIENT_ID, clientSecret: SECRET });
		await expect(link.signIn()).rejects.toThrow(/did not allow: Send email/);
		expect(link.status()).toMatchObject({ linked: false });
		expect(link.status().problem).toMatch(/tick both boxes/);
		expect(fake.revoked).toEqual([fake.refresh]);
	});

	it("a cancelled sign-in and a time-out leave Rozi not linked, and close the listener", async () => {
		const seen: { url?: URL } = {};
		const a = makeLink(undefined, "denied", seen).link;
		await a.saveClient({ clientId: CLIENT_ID, clientSecret: SECRET });
		await expect(a.signIn()).rejects.toThrow(/You cancelled the Google sign-in/);
		await expect(fetch(seen.url!.searchParams.get("redirect_uri")!)).rejects.toThrow();
		const b = makeLink(undefined, "none", seen).link;
		await b.saveClient({ clientId: CLIENT_ID, clientSecret: SECRET });
		await expect(b.signIn()).rejects.toThrow(/did not answer in 5 minutes/);
		expect(b.status()).toMatchObject({ linked: false, signingIn: false });
		await expect(fetch(seen.url!.searchParams.get("redirect_uri")!)).rejects.toThrow();
	});

	it("a sign-in that Google ended (invalid_grant) unlinks with a clear message; Unlink revokes and forgets", async () => {
		const { link, settings } = makeLink();
		await link.saveClient({ clientId: CLIENT_ID, clientSecret: SECRET });
		await link.signIn();
		fake.revoked.push(fake.refresh!);
		const c = await link.check();
		expect(c.ok).toBe(false);
		expect(c.error).toMatch(/Google ended Rozi's access/);
		expect(link.status()).toMatchObject({ linked: false, account: null });
		fake.revoked = [];
		await link.signIn();
		const token = fake.refresh;
		const s = await link.unlink();
		expect(s).toMatchObject({ linked: false, clientSet: true });
		expect(fake.revoked).toEqual([token]);
		expect(settings.m.has(K.refreshToken)).toBe(false);
	});

	it("says in plain words when the Gmail API is off, and ends the unused token", async () => {
		fake.apiOff = true;
		const { link, settings } = makeLink();
		await link.saveClient({ clientId: CLIENT_ID, clientSecret: SECRET });
		await expect(link.signIn()).rejects.toThrow(/The Gmail API is off in your Google Cloud project/);
		expect(link.status()).toMatchObject({ linked: false });
		expect(fake.revoked).toEqual([fake.refresh]);
		expect(settings.m.has(K.refreshToken)).toBe(false);
		fake.apiOff = false;
		fake.revoked = [];
		await link.signIn();
		fake.apiOff = true;
		const c = await link.check();
		expect(c.error).toMatch(/The Gmail API is off/);
		expect(link.status().linked).toBe(true);
	});

	it("checks the client: Desktop file only, a real client ID form; a new client ends the old link", async () => {
		const file = (o: unknown) => JSON.stringify(o);
		expect(parseClientFile(file({ installed: { client_id: CLIENT_ID, client_secret: SECRET, redirect_uris: ["http://localhost"] } }))).toEqual({ clientId: CLIENT_ID, clientSecret: SECRET });
		expect(() => parseClientFile(file({ web: { client_id: CLIENT_ID, client_secret: SECRET } }))).toThrow(/Desktop app/);
		expect(() => parseClientFile("not json")).toThrow(/not JSON/);
		expect(() => parseClientFile(file({ installed: { client_id: "nope", client_secret: SECRET } }))).toThrow(/no Desktop client/);
		const { link, settings } = makeLink();
		await expect(link.saveClient({ clientId: "abc", clientSecret: SECRET })).rejects.toThrow(/apps\.googleusercontent\.com/);
		await expect(link.signIn()).rejects.toThrow(/Add the Desktop client first/);
		await link.saveClient({ clientId: CLIENT_ID, clientSecret: SECRET });
		await link.signIn();
		expect(link.status().clientHint).toBe("1234…apps.googleusercontent.com");
		await link.saveClient({ clientId: CLIENT_ID.replace("123456789012", "999999999999"), clientSecret: SECRET });
		expect(link.status().linked).toBe(false);
		expect(settings.m.has(K.refreshToken)).toBe(false);
	});
});
