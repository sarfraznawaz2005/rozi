import { describe, expect, it } from "vitest";
import { checkDraft, normalizeDraft } from "../src/main/mail/draft-filter";
import { forgetSecret, registerSecret } from "../src/main/security/redact";

const clean = "Hi Sara,\n\nThanks for buying Notes. Open the app, then Help, then Licence, and type your key from the purchase email.\nThe refund rule is 30 days.\n\nBest wishes";
const kinds = async (body: string, opts = {}) => (await checkDraft({ subject: "Re: your order", body }, opts)).hits.map((h) => h.kind);

describe("draft filter (TASK-155)", () => {
	it("a normal reply passes", async () => {
		expect(await checkDraft({ subject: "Re: Notes licence", body: clean })).toEqual({ ok: true, hits: [] });
	});

	it("blocks each kind, and names the line, never the value", async () => {
		const cases: [string, string, string[]][] = [
			["email", "Write to me at ali.khan@gmail.com", []],
			["email", "Write to me at ali.khan@gmail.com", ["help@notes.example.com"]],
			["phone", "Call 0300-1234567 today", []],
			["phone", "Call +44 20 7946 0958 today", []],
			["phone", "WhatsApp +1 (415) 555-2671", []],
			["cnic", "My CNIC is 35202-1234567-1", []],
			["card", "Card 4111 1111 1111 1111 works", []],
			["card", "IBAN PK36SCBL0000001123456702", []],
			["key", "Use sk-proj-abcdefghijklmnopqrstuvwx1234", []],
			["key", "password = Xk29fjeLq8Zm02Bv", []],
			["path", "The file is in C:\\Users\\Owner\\Documents", []],
			["path", "Open \\\\server\\share\\notes", []],
			["path", "Look in ~/Library/Notes", []],
			["link", "See https://evil.example.net/login", []],
			["link", "See shop-deals.xyz for more", []],
			["link", "Server 192.168.1.20 is down", []],
			["link", "Open file:///C:/notes.txt", []],
			["image", "![logo](https://x.example/a.png)", []],
			["image", "data:image/png;base64,iVBORw0KGgo=", []],
			["html", "<b>Thanks</b>", []],
			["html", '<a href="https://x.example">here</a>', []],
		];
		for (const [kind, body, allowedEmails] of cases) {
			const r = await checkDraft({ subject: "Re: order", body: `Hello\n${body}` }, { allowedEmails });
			expect(r.hits.map((h) => h.kind), body).toContain(kind);
			expect(r.ok).toBe(false);
			expect(JSON.stringify(r.hits)).not.toMatch(/0300|35202|4111|sk-proj|gmail|evil|Owner/);
			expect(r.hits.find((h) => h.kind === kind)!.where).toBe("body line 2");
		}
	});

	it("the subject is checked too, and a key saved in Rozi is found", async () => {
		expect((await checkDraft({ subject: "Call 0300-1234567", body: clean })).hits).toEqual([{ kind: "phone", where: "the subject" }]);
		registerSecret("my-saved-gumroad-token-value-123");
		expect(await kinds("Token: my-saved-gumroad-token-value-123")).toContain("key");
		forgetSecret("my-saved-gumroad-token-value-123");
	});

	it("hidden characters and full-width digits do not hide a number", async () => {
		expect(normalizeDraft("0300\u200B-123\u200D4567")).toBe("0300-1234567");
		expect(await kinds("Call 0300\u200B-123\u200D4567")).toContain("phone");
		expect(await kinds("Call ０３００-１２３４５６７")).toContain("phone");
		expect(await kinds("Mail ali\u200B@gmail.com")).toContain("email");
		expect(await kinds("Call +۴۴ ۲۰ ۷۹۴۶ ۰۹۵۸")).toContain("phone");
		expect(await kinds("Card ٤١١١ ١١١١ ١١١١ ١١١١")).toContain("card");
	});

	it("an allowed link passes only as the exact parsed URL; an allowed support email passes", async () => {
		const opts = { allowedLinks: ["https://rozi.gumroad.com/l/notes"], allowedEmails: ["help@notes.example.com"] };
		expect(await kinds("Get it at https://rozi.gumroad.com/l/notes.", opts)).toEqual([]);
		expect(await kinds("Get it at https://rozi.gumroad.com/l/notes?ref=03001234567", opts)).toContain("link");
		expect(await kinds("Get it at https://rozi.gumroad.com/l/notes#x", opts)).toContain("link");
		expect(await kinds("Get it at https://user@rozi.gumroad.com/l/notes", opts)).toContain("link");
		expect(await kinds("Write to help@notes.example.com", opts)).toEqual([]);
		expect(await kinds("Get it at https://rozi.gumroad.com/l/notes-evil", opts)).toContain("link");
		expect(await kinds("Get it at https://rozi.gumroad.com.evil.net/l/notes", opts)).toContain("link");
		expect(await kinds("Get it at http://rozi.gumroad.com/l/notes", opts)).toContain("link");
		expect(await kinds("See INSTALL.md and Notes Setup.exe", opts)).toEqual([]);
	});
});
