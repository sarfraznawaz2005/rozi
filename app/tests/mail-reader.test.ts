import { join } from "node:path";
import type { gmail_v1 } from "@googleapis/gmail";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { authResults, headerMap, readMessage, verdict } from "../src/main/mail/parse";
import { createMailReader, MAX_NEW_PER_RUN } from "../src/main/mail/reader";
import { tempDir } from "./helpers";

/**
 * TASK-153: the mail reader's filters, with made-up sample mail only. Criterion: bad and auto-reply samples are
 * filtered. Gmail is faked; nothing leaves the PC.
 */
const b64 = (s: string, enc: BufferEncoding = "utf8") => Buffer.from(s, enc).toString("base64url");
const GOOD_AR = "mx.google.com; dkim=pass header.i=@shop.example header.s=s1; spf=pass (google.com: domain of buyer@shop.example designates 192.0.2.1 as permitted sender) smtp.mailfrom=buyer@shop.example; dmarc=pass (p=NONE sp=NONE dis=NONE) header.from=shop.example";

type H = [string, string][];
function msg(id: string, headers: H, opts: { text?: string; html?: string; attachment?: boolean; internalDate?: string } = {}): gmail_v1.Schema$Message {
	const parts: gmail_v1.Schema$MessagePart[] = [];
	if (opts.text !== undefined) parts.push({ mimeType: "text/plain", headers: [{ name: "Content-Type", value: "text/plain; charset=UTF-8" }], body: { data: b64(opts.text) } });
	if (opts.html !== undefined) parts.push({ mimeType: "text/html", headers: [{ name: "Content-Type", value: "text/html; charset=UTF-8" }], body: { data: b64(opts.html) } });
	if (opts.attachment) parts.push({ mimeType: "application/pdf", filename: "invoice.pdf", body: { attachmentId: "att-1", size: 5000 } });
	return {
		id,
		threadId: `t-${id}`,
		internalDate: opts.internalDate ?? "1764800000000",
		snippet: "snippet text",
		payload: { mimeType: "multipart/mixed", headers: headers.map(([name, value]) => ({ name, value })), parts },
	};
}
const base = (ar: string | null, extra: H = []): H => [...(ar === null ? [] : ([["Authentication-Results", ar]] as H)), ["From", '"Ayesha Khan" <Buyer@Shop.example>'], ["Subject", "Order question"], ["Message-ID", "<abc@shop.example>"], ...extra];

describe("sender check and auto-replies (TASK-153)", () => {
	it("a good mail passes; its text, HTML, address and Google's date are kept", () => {
		const m = readMessage(msg("good", base(GOOD_AR, [["Reply-To", "other@shop.example"]]), { text: "Hello, is the CV service open?", html: "<p>Hello</p>", attachment: true }));
		expect(m).toMatchObject({ status: "ok", filterReason: null, autoReply: false, fromAddr: "buyer@shop.example", fromName: "Ayesha Khan", replyTo: "other@shop.example", subject: "Order question", text: "Hello, is the CV service open?", html: "<p>Hello</p>", spf: "pass", dkim: "pass", dmarc: "pass", messageId: "<abc@shop.example>" });
		expect(m.receivedAt).toBe(new Date(1764800000000).toISOString());
	});

	it("rule 1: no Google result, or a top result from another server, is filtered (fail closed)", () => {
		expect(readMessage(msg("none", base(null), { text: "x" }))).toMatchObject({ status: "filtered", filterReason: "no-google-check", text: "", html: null });
		expect(readMessage(msg("other", base("relay.example.net; spf=pass; dkim=pass; dmarc=pass"), { text: "x" })).filterReason).toBe("no-google-check");
	});

	it("rule 2: SPF, DKIM and DMARC fail is filtered and keeps no body", () => {
		const m = readMessage(msg("bad", base("mx.google.com; dkim=fail header.i=@bank.example; spf=fail smtp.mailfrom=bank.example; dmarc=fail (p=REJECT) header.from=bank.example"), { text: "Send your PIN", html: "<b>PIN</b>" }));
		expect(m).toMatchObject({ status: "filtered", filterReason: "dmarc-fail", text: "", html: null, spf: "fail", dkim: "fail", dmarc: "fail" });
	});

	it("only the top header counts: a forged pass below Google's fail does not help", () => {
		const h = base("mx.google.com; spf=fail smtp.mailfrom=bank.example; dkim=none; dmarc=none", [["Authentication-Results", "mx.google.com; spf=pass; dkim=pass; dmarc=pass"]]);
		expect(authResults(headerMap(h.map(([name, value]) => ({ name, value }))))).toEqual({ server: "mx.google.com", spf: "fail", dkim: "none", dmarc: "none" });
		expect(readMessage(msg("forged", h, { text: "x" })).filterReason).toBe("sender-not-proven");
	});

	it("rules 3 and 4: forwarded mail (SPF fail, DKIM and DMARC pass) passes; SPF softfail with nothing else is filtered; SPF pass alone passes", () => {
		const a = (s: string) => authResults(headerMap([{ name: "Authentication-Results", value: s }]));
		expect(verdict(a("mx.google.com; dkim=pass header.i=@shop.example; spf=fail smtp.mailfrom=fwd.example; dmarc=pass header.from=shop.example"), false)).toBeNull();
		expect(verdict(a("mx.google.com; spf=softfail smtp.mailfrom=x.example; dkim=none; dmarc=none"), false)).toBe("sender-not-proven");
		expect(verdict(a("mx.google.com; spf=pass smtp.mailfrom=x.example"), false)).toBeNull();
		// Several DKIM results: any pass counts.
		expect(a("mx.google.com; dkim=fail header.i=@a.example; dkim=pass header.i=@b.example; spf=none").dkim).toBe("pass");
		// A comment that contains "spf=pass" does not count.
		expect(a("mx.google.com; spf=fail (looks like spf=pass but is not) smtp.mailfrom=x.example").spf).toBe("fail");
	});

	it("rule 5: auto-replies, list mail and no-reply senders are filtered, even when the sender is proven", () => {
		const one = (extra: H, from?: string) => readMessage(msg("a", [["Authentication-Results", GOOD_AR], ["From", from ?? "buyer@shop.example"], ["Subject", "x"], ...extra], { text: "x" }));
		expect(one([["Auto-Submitted", "auto-replied"]])).toMatchObject({ status: "filtered", filterReason: "auto-reply", autoReply: true });
		expect(one([["auto-submitted", "auto-generated"]]).filterReason).toBe("auto-reply");
		expect(one([["List-Unsubscribe", "<mailto:u@shop.example>"]]).filterReason).toBe("auto-reply");
		expect(one([["Precedence", "bulk"]]).filterReason).toBe("auto-reply");
		expect(one([], "No-Reply <no-reply@shop.example>").filterReason).toBe("auto-reply");
		expect(one([["Auto-Submitted", "no"]]).filterReason).toBeNull();
	});

	it("reads a Latin-1 body, uses the HTML as text when there is no text part, and never reads an attachment", () => {
		const m = msg("l1", base(GOOD_AR), {});
		m.payload!.parts = [{ mimeType: "text/plain", headers: [{ name: "Content-Type", value: "text/plain; charset=ISO-8859-1" }], body: { data: b64("Café", "latin1") } }];
		expect(readMessage(m).text).toBe("Café");
		expect(readMessage(msg("h", base(GOOD_AR), { html: "<p>Only <b>HTML</b></p>", attachment: true })).text).toBe("Only HTML");
	});
});

const dbs: Db[] = [];
afterEach(() => {
	for (const d of dbs.splice(0)) if (d.isOpen) d.close();
});
async function newDb() {
	const d = openFile(join(tempDir(), "rozi.db"));
	dbs.push(d);
	await runMigrations(d, MIGRATIONS);
	return d;
}

function fakeGmail(messages: gmail_v1.Schema$Message[]) {
	const calls: string[] = [];
	const g = {
		users: {
			messages: {
				list: async (p: gmail_v1.Params$Resource$Users$Messages$List) => {
					calls.push(`list ${JSON.stringify(p.labelIds)} ${p.q}`);
					return { data: { messages: messages.map((m) => ({ id: m.id })) } };
				},
				get: async (p: gmail_v1.Params$Resource$Users$Messages$Get) => {
					calls.push(`get ${p.id} ${p.format}`);
					return { data: messages.find((m) => m.id === p.id)! };
				},
				attachments: { get: async () => calls.push("attachment") },
			},
		},
	} as unknown as gmail_v1.Gmail;
	return { g, calls };
}

describe("the reader (TASK-153)", () => {
	it("reads only the inbox of the last 14 days, stores each mail once, and keeps no body of filtered mail", async () => {
		const d = await newDb();
		const box = [msg("m1", base(GOOD_AR), { text: "Hi", attachment: true }), msg("m2", base(null), { text: "Bad" }), msg("m3", [["Authentication-Results", GOOD_AR], ["From", "x@shop.example"], ["Auto-Submitted", "auto-replied"], ["Subject", "Away"]], { text: "I am away" })];
		const { g, calls } = fakeGmail(box);
		const r = createMailReader({ getDb: () => d, withGmail: (fn) => fn(g) });
		expect(await r.run()).toMatchObject({ added: 1, filtered: 2, error: null });
		expect(calls[0]).toBe('list ["INBOX"] newer_than:14d');
		expect(calls).not.toContain("attachment");
		expect(await r.run()).toMatchObject({ added: 0, filtered: 0 });
		expect(calls.filter((c) => c.startsWith("get"))).toHaveLength(3);
		const rows = d.prepare("SELECT id, status, filter_reason, text, html FROM mail_messages ORDER BY id").all();
		expect(rows).toEqual([
			{ id: "m1", status: "ok", filter_reason: null, text: "Hi", html: null },
			{ id: "m2", status: "filtered", filter_reason: "no-google-check", text: "", html: null },
			{ id: "m3", status: "filtered", filter_reason: "auto-reply", text: "", html: null },
		]);
		// The table itself refuses a filtered row with a body.
		expect(() => d.prepare("INSERT INTO mail_messages (id, thread_id, from_addr, subject, received_at, text, status, filter_reason, auto_reply, fetched_at) VALUES ('x', 't', 'a@b.c', 's', 'r', 'body', 'filtered', 'dmarc-fail', 0, 'f')").run()).toThrow();
	});

	it("reads at most 50 new mails per run; the next run reads the rest; an error is reported, not thrown", async () => {
		const d = await newDb();
		const box = Array.from({ length: 60 }, (_, i) => msg(`n${i}`, base(GOOD_AR), { text: `mail ${i}` }));
		const { g } = fakeGmail(box);
		const r = createMailReader({ getDb: () => d, withGmail: (fn) => fn(g) });
		expect((await r.run()).added).toBe(MAX_NEW_PER_RUN);
		expect((await r.run()).added).toBe(10);
		const broken = createMailReader({
			getDb: () => d,
			withGmail: async () => {
				throw new Error("Gmail is not linked.");
			},
		});
		expect(await broken.run()).toMatchObject({ added: 0, filtered: 0, error: "Gmail is not linked." });
	});
});
