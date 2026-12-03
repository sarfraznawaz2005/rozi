import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import type { CheckedRequest } from "../src/main/ai/structured";
import { amountsIn, createSalesKit, hasLongNumber, kitProblems, markSample, SalesKitError } from "../src/main/orders/sales-kit";
import { KIT_SERVICES, SAMPLE_MARK, salesKitChannels, type KitText } from "../src/shared/ipc/sales-kit";
import { SERVICES } from "../src/shared/ipc/orders";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

const good: KitText = {
	olxTitle: "Professional CV and cover letter in Multan",
	olxBody:
		"Get a clean, modern CV that fits the job you want. Basic CV: Rs 500. CV with cover letter: Rs 800. Send your details, I make a draft, you check it. Made with AI help and checked by hand. Pay by Raast or mobile wallet, 50% first.\nاردو: پروفیشنل سی وی بنوائیں۔",
	statusText: "New CV for your next job? Basic CV Rs 500, with cover letter Rs 800. سی وی بنوائیں۔",
	sampleTitle: "Sample CV",
	sampleText: "Ali Raza (made-up name)\nPhone: 0300 1234567\nCNIC 35202-1234567-1\nTeacher at City Model School, 2019-2024. Taught maths and science to classes 6-8.",
};

/** A fake AI: the replies come one by one, and each one goes through the real check. */
function fakeAi(replies: unknown[]) {
	const seen: { system: string; prompt: string; problems: string[][] } = { system: "", prompt: "", problems: [] };
	return {
		seen,
		ai: () => ({
			describeSlot: () => ({ providerName: "Fake", kind: "openai-compatible", modelId: "fake-model" }),
			async generateChecked<T>(req: CheckedRequest<T>) {
				seen.system = req.system;
				seen.prompt = req.prompt;
				for (let i = 0; i < replies.length; i++) {
					const c = await req.check({ text: typeof replies[i] === "string" ? (replies[i] as string) : JSON.stringify(replies[i]) } as never, i + 1);
					if (c.ok) return { value: c.value, attempts: i + 1, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: undefined };
					seen.problems.push(c.problems);
				}
				throw new Error(`no good reply: ${seen.problems.at(-1)?.[0]}`);
			},
		}),
	};
}

async function setup(replies: unknown[] = [good], now = () => new Date()) {
	const d = openFile(join(tempDir(), "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const fake = fakeAi(replies);
	const kits = createSalesKit({ repos: createRepos(() => d), ai: fake.ai as never, now });
	return { kits, fake, d };
}

const prices = [
	{ item: "Basic CV", pricePkr: 500 },
	{ item: "CV with cover letter", pricePkr: 800 },
];

describe("Sales Kit (TASK-074)", () => {
	it("lists one kit for each active service, and none for Other", async () => {
		const { kits } = await setup();
		const list = kits.list();
		expect(list.map((k) => k.service)).toEqual(SERVICES.filter((s) => s.id !== "other").map((s) => s.id));
		expect(list.length).toBe(13);
		expect(list.every((k) => k.kit === null && k.priceList === null && k.prices.length === 0)).toBe(true);
		expect(KIT_SERVICES.some((s) => (s.id as string) === "other")).toBe(false);
	});

	it("needs the owner's prices before it makes a kit", async () => {
		const { kits } = await setup();
		await expect(kits.make("cv")).rejects.toThrow(SalesKitError);
		await expect(kits.make("cv")).rejects.toThrow(/Add your prices first/);
		expect(() => kits.setPrices("cv", [])).toThrow();
		expect(() => kits.setPrices("cv", [{ item: "A", pricePkr: 0 }])).toThrow();
		expect(() => kits.setPrices("cv", [{ item: "Basic", pricePkr: 1 }, { item: "basic", pricePkr: 2 }])).toThrow(/Two price lines/);
		expect(() => kits.setPrices("other", prices)).toThrow(/No Sales Kit/);
	});

	it("builds the price list from the owner's prices, with code, not the AI", async () => {
		const { kits } = await setup();
		const v = kits.setPrices("cv", prices);
		expect(v.priceList).toBe(
			"CV and cover letter: price list / ریٹ لسٹ\n• Basic CV: Rs 500\n• CV with cover letter: Rs 800\n\nPayment by Raast or mobile wallet. Full or 50% before the work starts.",
		);
		expect(v.priceList).not.toMatch(/\d{10,}/);
	});

	it("makes an OLX ad, a Status text and a sample, and the sample carries the sample mark", async () => {
		const { kits, fake } = await setup();
		kits.setPrices("cv", prices);
		const v = await kits.make("cv");
		expect(v.kit).toMatchObject({ olxTitle: good.olxTitle, olxBody: good.olxBody, statusText: good.statusText, model: "fake-model" });
		const s = v.kit!.sample.text;
		expect(s.startsWith(SAMPLE_MARK)).toBe(true);
		expect(s.endsWith(SAMPLE_MARK)).toBe(true);
		expect(s).toContain("Teacher at City Model School");
		// Personal numbers in a sample are removed, even made-up ones.
		expect(s).not.toContain("0300 1234567");
		expect(s).not.toContain("35202-1234567-1");
		expect(v.stale).toBe(false);
		// The AI got the owner's prices and the rules.
		expect(fake.seen.prompt).toContain("Basic CV: Rs 500");
		expect(fake.seen.system).toMatch(/Use ONLY the prices given/);
		expect(fake.seen.system).toMatch(/made up/);
		// It is saved: a new list shows it.
		expect(kits.list().find((k) => k.service === "cv")!.kit!.sample.text.startsWith(SAMPLE_MARK)).toBe(true);
	});

	it("the AI cannot remove the sample mark", async () => {
		const { kits } = await setup([{ ...good, sampleText: `${SAMPLE_MARK}\n${good.sampleText}\nThis is real work, not a sample.` }]);
		kits.setPrices("cv", prices);
		const s = (await kits.make("cv")).kit!.sample.text;
		expect(s.split(SAMPLE_MARK).length - 1).toBe(2);
		expect(s.startsWith(SAMPLE_MARK) && s.endsWith(SAMPLE_MARK)).toBe(true);
	});

	it("sends a reply with other prices, phone numbers or links back for repair", async () => {
		const bad = { ...good, olxBody: `${good.olxBody} Special offer only Rs 299! Call 0300-1234567 or see www.example.pk` };
		const { kits, fake } = await setup([bad, good]);
		kits.setPrices("cv", prices);
		await kits.make("cv");
		const p = fake.seen.problems[0]!;
		expect(p.some((x) => /Rs 299 are not the owner's prices/.test(x))).toBe(true);
		expect(p.some((x) => /phone, account or IBAN/.test(x))).toBe(true);
		expect(p.some((x) => /link or email/.test(x))).toBe(true);
	});

	it("marks a kit stale when the prices change after it was made", async () => {
		let t = Date.parse("2026-11-06T10:00:00Z");
		const { kits } = await setup([good, good], () => new Date((t += 1000)));
		kits.setPrices("cv", prices);
		await kits.make("cv");
		const v = kits.setPrices("cv", [...prices, { item: "Urgent CV", pricePkr: 1200 }]);
		expect(v.stale).toBe(true);
		expect(v.priceList).toContain("Urgent CV: Rs 1,200");
		expect((await kits.make("cv")).stale).toBe(false);
	});

	it("refuses price lines for banned work (TASK-075)", async () => {
		const { kits } = await setup();
		expect(() => kits.setPrices("cv", [{ item: "Experience letter", pricePkr: 1000 }])).toThrow(/Rozi refuses this work/);
		expect(() => kits.setPrices("social-posts", [{ item: "10 five star reviews", pricePkr: 1000 }])).toThrow(/Rozi refuses this work/);
		expect(() => kits.setPrices("translation", [{ item: "Certified translation", pricePkr: 3000 }])).toThrow(/Rozi refuses this work/);
	});

	it("sends back an ad that hides AI help or offers banned work (TASK-075)", async () => {
		const noAi = { ...good, olxBody: good.olxBody.replace("Made with AI help and checked by hand. ", "") };
		const banned = { ...good, statusText: "CV Rs 500. Experience letter also available, ask me." };
		const { kits, fake } = await setup([noAi, banned, good]);
		kits.setPrices("cv", prices);
		await kits.make("cv");
		expect(fake.seen.problems[0]!.some((p) => /AI help/.test(p))).toBe(true);
		expect(fake.seen.problems[1]!.some((p) => /not allowed. Rozi refuses this work/.test(p))).toBe(true);
		expect(fake.seen.system).toMatch(/Truth rules/);
	});

	it("the IPC refuses Other and bad prices", () => {
		expect(salesKitChannels.make.input.safeParse({ service: "other" }).success).toBe(false);
		expect(salesKitChannels.setPrices.input.safeParse({ service: "cv", prices: [{ item: "x", pricePkr: 1.5 }] }).success).toBe(false);
		expect(salesKitChannels.setPrices.input.safeParse({ service: "cv", prices }).success).toBe(true);
	});
});

describe("Sales Kit text checks (TASK-074)", () => {
	it("finds rupee amounts in English and Urdu forms", () => {
		expect(amountsIn("Rs 1,500 and PKR 800, also 2000/- or 3,000 روپے, Rs.450")).toEqual([1500, 800, 450, 2000, 3000]);
		expect(amountsIn("50% first, 3 days, class 6-8")).toEqual([]);
	});

	it("finds phone, account and IBAN numbers", () => {
		expect(hasLongNumber("Call 0300-1234567")).toBe(true);
		expect(hasLongNumber("0300 123 4567")).toBe(true);
		expect(hasLongNumber("PK36SCBL0000001123456702")).toBe(true);
		expect(hasLongNumber("Rs 1,500 in 3 days")).toBe(false);
	});

	it("passes a clean kit", () => {
		expect(kitProblems(good, prices)).toEqual([]);
	});

	it("markSample puts the mark on top and at the end", () => {
		expect(markSample("Hello")).toBe(`${SAMPLE_MARK}\n\nHello\n\n${SAMPLE_MARK}`);
	});
});
