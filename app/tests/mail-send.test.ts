import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { gmail_v1 } from "@googleapis/gmail";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createMailLimits } from "../src/main/mail/limits";
import { buildRaw, createSendGate, sendHash, SendError } from "../src/main/mail/send";
import { createSupport } from "../src/main/mail/support";
import { tempDir } from "./helpers";

/**
 * TASK-156: the send gate. Criterion: changed text fails, and reuse of an approval fails. Gmail is a fake object here:
 * no network, no real mail. Made-up addresses only.
 */
const dbs: Db[] = [];
afterEach(() => {
	for (const d of dbs.splice(0)) if (d.isOpen) d.close();
});

async function setup(opts: { fail?: boolean; noId?: boolean } = {}) {
	const d = openFile(join(tempDir(), "rozi.db"));
	dbs.push(d);
	await runMigrations(d, MIGRATIONS);
	const t = new Date().toISOString();
	d.prepare(
		"INSERT INTO mail_messages (id, thread_id, message_id, from_addr, from_name, reply_to, subject, received_at, text, html, status, filter_reason, auto_reply, spf, dkim, dmarc, fetched_at) VALUES ('m1', 't-m1', '<m1@shop.example>', 'buyer@shop.example', 'Buyer', 'other@else.example', 'Planner', ?, 'Thanks', NULL, 'ok', NULL, 0, 'pass', 'pass', 'pass', ?)",
	).run(t, t);
	d.prepare("INSERT INTO mail_replies (id, mail_id, outcome, category, reasons, attack, subject, body, made_by, state, created_at, updated_at) VALUES ('r1', 'm1', 'draft', 'question', '[]', 0, 'Re: Planner', 'Hello, thank you for your mail. Have a nice day.', 'AI', 'open', ?, ?)").run(t, t);
	const sent: gmail_v1.Params$Resource$Users$Messages$Send[] = [];
	const options: unknown[] = [];
	const g = {
		users: {
			messages: {
				send: async (p: gmail_v1.Params$Resource$Users$Messages$Send, o: unknown) => {
					sent.push(p);
					options.push(o);
					if (opts.fail) throw new Error("HTTP 500");
					return { data: opts.noId ? {} : { id: `g${sent.length}` } };
				},
			},
		},
	} as unknown as gmail_v1.Gmail;
	const limits = createMailLimits({ getDb: () => d });
	const gate = createSendGate({ getDb: () => d, withGmail: (fn) => fn(g), decide: (to) => limits.decide(to), allowedLinks: () => [] });
	const support = createSupport({ getDb: () => d, generate: async () => { throw new Error("no AI here"); }, skills: (b) => b, untrusted: { newCode: () => "x", wrap: (s) => s, rules: () => "" }, facts: () => [], madeBy: () => "AI" });
	return { d, gate, support, sent, options };
}

const hashOf = async (gate: ReturnType<typeof createSendGate>, id: string) => (await gate.view(id)).view!.hash;

describe("send gate (TASK-156)", () => {
	it("sends the exact approved draft once, to the checked sender, in the thread", async () => {
		const { d, gate, sent, options } = await setup();
		const v = (await gate.view("r1")).view!;
		expect(v.to).toBe("buyer@shop.example");
		expect(v.otherReplyTo).toBe(true);
		expect(v.blocked).toEqual([]);
		const a = gate.approve("r1", v.hash);
		expect(await gate.send(a)).toEqual({ gmailId: "g1" });
		expect(sent).toHaveLength(1);
		expect(options[0]).toEqual({ retry: false, timeout: 30_000 });
		expect(sent[0]!.requestBody!.threadId).toBe("t-m1");
		const raw = Buffer.from(sent[0]!.requestBody!.raw!, "base64url").toString("utf8");
		const [head, b64] = raw.split("\r\n\r\n");
		expect(head).toContain("To: buyer@shop.example\r\n");
		expect(head).toContain("Subject: Re: Planner\r\n");
		expect(head).toContain("In-Reply-To: <m1@shop.example>");
		expect(head).not.toMatch(/other@else/);
		expect(Buffer.from(b64!.replace(/\r\n/g, ""), "base64").toString("utf8")).toBe("Hello, thank you for your mail. Have a nice day.");
		expect((d.prepare("SELECT state FROM mail_replies WHERE id = 'r1'").get() as { state: string }).state).toBe("handled");
		expect((d.prepare("SELECT status, gmail_id FROM mail_approvals WHERE id = ?").get(a) as { status: string }).status).toBe("sent");
	});

	it("reuse of an approval fails, and a second approval of a sent draft fails", async () => {
		const { gate, sent } = await setup();
		const h = await hashOf(gate, "r1");
		const a = gate.approve("r1", h);
		await gate.send(a);
		await expect(gate.send(a)).rejects.toThrow(/already used/);
		expect(() => gate.approve("r1", h)).toThrow(SendError);
		expect(sent).toHaveLength(1);
	});

	it("two sends of one approval at once send one email", async () => {
		const { gate, sent } = await setup();
		const a = gate.approve("r1", await hashOf(gate, "r1"));
		const r = await Promise.allSettled([gate.send(a), gate.send(a)]);
		expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
		expect(sent).toHaveLength(1);
	});

	it("changed text fails: an edit after approval, a stale page hash, and a direct database change", async () => {
		const { d, gate, support, sent } = await setup();
		const h = await hashOf(gate, "r1");
		const a = gate.approve("r1", h);
		const edited = support.edit("r1", "Re: Planner", "Hello, here is a changed text. Best wishes.");
		await expect(gate.send(a)).rejects.toThrow(/no longer open/);
		// The page still shows the old text: approving with its hash fails for the new draft.
		expect(() => gate.approve(edited.id, h)).toThrow(/changed after you read it/);
		// The reply text cannot be changed in place.
		expect(() => d.prepare("UPDATE mail_replies SET body = 'other' WHERE id = ?").run(edited.id)).toThrow(/does not change/);
		// The approval hash cannot be changed either.
		const a2 = gate.approve(edited.id, await hashOf(gate, edited.id));
		expect(() => d.prepare("UPDATE mail_approvals SET hash = ? WHERE id = ?").run("0".repeat(64), a2)).toThrow(/used once/);
		// A changed recipient or thread changes the hash.
		d.prepare("UPDATE mail_messages SET from_addr = 'evil@else.example' WHERE id = 'm1'").run();
		await expect(gate.send(a2)).rejects.toThrow(/changed after you approved/);
		d.prepare("UPDATE mail_messages SET from_addr = 'buyer@shop.example', thread_id = 't-other' WHERE id = 'm1'").run();
		expect(() => gate.approve(edited.id, sendHash({ to: "buyer@shop.example", subject: "Re: Planner", body: "Hello, here is a changed text. Best wishes.", threadId: "t-m1", inReplyTo: "<m1@shop.example>" }))).toThrow(/changed after you read it/);
		expect(sent).toHaveLength(0);
	});

	it("the draft filter, a line break in the subject and the send limits stop a send", async () => {
		const { d, gate, support, sent } = await setup();
		const leak = support.edit("r1", "Re: Planner", "Call me on 0300 1234567 or see https://evil.example/x");
		const v = (await gate.view(leak.id)).view!;
		expect(v.blocked.join(" ")).toMatch(/phone number/);
		expect(v.blocked.join(" ")).toMatch(/a link that is not on the allowed list/);
		await expect(gate.send(gate.approve(leak.id, v.hash))).rejects.toThrow(/did not send/);
		expect(() => support.edit(leak.id, "Re: x\r\nBcc: a@b.example", "Hello there")).toThrow(/one line/);
		// Send limits: 15 minutes between two replies to the same address.
		const ok = support.edit(leak.id, "Re: Planner", "Hello, thank you. Best wishes.");
		createMailLimits({ getDb: () => d }).decide("buyer@shop.example");
		const a = gate.approve(ok.id, await hashOf(gate, ok.id));
		await expect(gate.send(a)).rejects.toThrow(/less than 15 minutes/);
		expect((d.prepare("SELECT status FROM mail_approvals WHERE id = ?").get(a) as { status: string }).status).toBe("refused");
		expect(sent).toHaveLength(0);
	});

	it("a failed or unconfirmed send is final and is never tried again", async () => {
		for (const o of [{ fail: true }, { noId: true }]) {
			const { gate, sent } = await setup(o);
			const h = await hashOf(gate, "r1");
			const a = gate.approve("r1", h);
			await expect(gate.send(a)).rejects.toThrow(/does not know if this email left/);
			await expect(gate.send(a)).rejects.toThrow(/already used/);
			expect(() => gate.approve("r1", h)).toThrow(/already sent once/);
			expect(sent).toHaveLength(1);
		}
	});

	it("a send left running when Rozi stopped becomes failed at start and is not sent again", async () => {
		const { d, gate, sent } = await setup();
		const a = gate.approve("r1", await hashOf(gate, "r1"));
		d.prepare("UPDATE mail_approvals SET status = 'sending' WHERE id = ?").run(a);
		expect(gate.recover()).toBe(1);
		expect((d.prepare("SELECT status, reason FROM mail_approvals WHERE id = ?").get(a) as { status: string; reason: string }).reason).toMatch(/does not know/);
		await expect(gate.send(a)).rejects.toThrow(/already used/);
		expect(sent).toHaveLength(0);
	});

	it("a header in the subject is encoded and cannot add headers", () => {
		const raw = Buffer.from(buildRaw({ replyId: "x", to: "a@b.example", subject: "Re: شکریہ", body: "Hi\nthere", threadId: "t", inReplyTo: null, otherReplyTo: false }), "base64url").toString("utf8");
		expect(raw).toContain("Subject: =?UTF-8?B?");
		expect(raw).not.toContain("In-Reply-To");
	});

	it("only send.ts calls Gmail's send, and no agent, support or approvals code imports it", () => {
		const root = join(__dirname, "../src/main");
		const files: string[] = [];
		const walk = (dir: string) => {
			for (const n of readdirSync(dir)) {
				const p = join(dir, n);
				if (statSync(p).isDirectory()) walk(p);
				else if (/\.tsx?$/.test(n)) files.push(p);
			}
		};
		walk(root);
		const senders = files.filter((f) => /messages\s*\.\s*send\s*\(/.test(readFileSync(f, "utf8"))).map((f) => f.slice(root.length + 1).replace(/\\/g, "/"));
		expect(senders).toEqual(["mail/send.ts"]);
		const importers = files.filter((f) => /from\s+["'][^"']*mail\/(send|inbox)["']/.test(readFileSync(f, "utf8"))).map((f) => f.slice(root.length + 1).replace(/\\/g, "/"));
		expect(importers.filter((f) => /^(agents|support|approvals|ai)\//.test(f))).toEqual([]);
		expect(readFileSync(join(root, "mail/send.ts"), "utf8")).not.toMatch(/from\s+["']\.\.\/ai|mailGenerate/);
	});
});
