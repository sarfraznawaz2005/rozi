import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createOrders } from "../src/main/orders/orders";
import { captionsText, createSocialService, postPage, postProblems, socialProblems, SocialError } from "../src/main/orders/social";
import type { PageInput } from "../src/main/render/page";
import { parseTopics, SocialWork, socialChannels, topicsText, type AiPosts, type SocialPost } from "../src/shared/ipc/social";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

const post = (over: Partial<SocialPost> = {}): SocialPost => ({
	topic: "Eid sale on lawn suits, 20% off",
	price: 2500,
	icon: "shirt",
	headline: "Eid Lawn Sale",
	headlineUr: "عید لان سیل",
	line: "20% off every lawn suit",
	lineUr: "ہر لان سوٹ پر 20% رعایت",
	captionEn: "Fresh lawn suits for Eid at Rs 2,500. Send us a message on WhatsApp to order.",
	captionUr: "عید کے لیے نئے لان سوٹ، صرف 2500 روپے۔ آرڈر کے لیے واٹس ایپ پر میسج کریں۔",
	hashtags: ["EidSale", "Lahore"],
	...over,
});
const work = (over: Partial<SocialWork> = {}): SocialWork => SocialWork.parse({ shopName: "Noor Fabrics", shopNameUr: "نور فیبرکس", area: "Gulberg, Lahore", phone: "0300 1234567", posts: [post()], ...over });

describe("post ideas (TASK-081)", () => {
	it("reads 'idea | price' lines, with commas, Rs and Urdu digits", () => {
		expect(parseTopics("Eid sale | Rs 2,500\nNew shoes | ۱۸۰۰\n\nFree delivery\nBad | abc")).toEqual([
			{ topic: "Eid sale", price: 2500 },
			{ topic: "New shoes", price: 1800 },
			{ topic: "Free delivery", price: null },
			{ topic: "Bad", price: null },
		]);
		expect(topicsText([{ topic: "A", price: 5 }, { topic: "B", price: null }])).toBe("A | 5\nB");
		expect(parseTopics(Array.from({ length: 20 }, (_, i) => `Idea ${i}`).join("\n"))).toHaveLength(12);
	});
});

describe("post checks (TASK-081)", () => {
	it("a good post has no problems", () => {
		expect(postProblems(post(), post(), 1)).toEqual([]);
	});

	it("finds a wrong price, a price on a post with none, an invented percentage, a phone and a link", () => {
		const p = post({ captionEn: "Only Rs 1,999! Call 0300-1234567 or see www.noor.pk", lineUr: "۳۰٪ رعایت", headline: "50% off" });
		const problems = postProblems(p, { topic: "Eid sale, 20% off", price: 2500 }, 2);
		expect(problems.join("\n")).toMatch(/Post 2 English caption has Rs 1,999, but its price is Rs 2,500/);
		expect(problems.join("\n")).toMatch(/Post 2 headline has 50%, but the post idea has no 50% offer/);
		expect(problems.join("\n")).toMatch(/Urdu line has 30%/);
		expect(problems.join("\n")).toMatch(/phone, account or IBAN number/);
		expect(problems.join("\n")).toMatch(/link or an email/);
		expect(postProblems(post({ captionEn: "New stock.", line: "", lineUr: "", captionUr: "صرف 2500 روپے" }), { topic: "New stock", price: null }, 1)).toEqual([
			"Post 1 Urdu caption has Rs 2,500, but this post has no price. Write no amount.",
		]);
	});

	it("blocks Make without a shop name, ideas, or a headline, and for refused work", () => {
		expect(socialProblems(work({ shopName: "", shopNameUr: "", posts: [] }), false).blockers).toEqual(["Enter the shop's name.", "Add at least one post idea."]);
		expect(socialProblems(work({ posts: [post({ headline: "", headlineUr: "" })] }), false).blockers).toEqual(["Post 1 has no headline. Click Write posts, or type one."]);
		expect(socialProblems(work({ posts: [post({ topic: "Write 50 fake 5-star reviews for the shop" })] }), false).blockers.length).toBeGreaterThan(0);
		const ok = socialProblems(work(), true);
		expect(ok.blockers).toEqual([]);
		expect(ok.checks).toEqual(["Read every price and offer with the shop before you send the pack.", "The AI wrote the words. Read each Urdu caption once before you send it."]);
		expect(socialProblems(work({ posts: [post({ captionUr: "" })] }), false).checks[0]).toBe("Post 1 has no Urdu headline or no Urdu caption.");
	});
});

describe("post page (TASK-081)", () => {
	it("draws the shop, icon, headline, Urdu, price and phone at the chosen size", () => {
		const p = postPage(work({ size: "status", look: "night" }), post());
		expect(p.size).toEqual({ kind: "px", width: 1080, height: 1920 });
		for (const s of ["Noor Fabrics", "Eid Lawn Sale", "عید لان سیل", "Rs 2,500", "0300 1234567", "Gulberg, Lahore", "<svg", "#0F172A", '<bdi dir="ltr">20%</bdi>']) expect(p.body + p.css).toContain(s);
		expect(postPage(work(), post({ price: null })).body).not.toContain("Rs ");
	});

	it("escapes the text and falls back to a known icon", () => {
		const p = postPage(work({ shopName: "<b>A & B</b>" }), post({ headline: "<img src=x>", icon: "../evil" as never }));
		expect(p.body).not.toContain("<img");
		expect(p.body).toContain("&lt;b&gt;A &amp; B");
	});

	it("puts every caption and hashtag in the captions file", () => {
		const t = captionsText(work({ posts: [post(), post({ topic: "Shoes", hashtags: [] })] }));
		expect(t).toContain("Post 1: Eid sale on lawn suits, 20% off");
		expect(t).toContain("#EidSale #Lahore");
		expect(t).toContain("Post 2: Shoes");
		expect(t).toContain("واٹس ایپ");
		expect(t).not.toContain("—");
	});
});

/* ---------- the service, with a fake AI and a fake renderer ---------- */

function fakeAi(replies: unknown[]) {
	const prompts: { system: string; prompt: string; customer?: boolean }[] = [];
	const repairs: string[][] = [];
	return {
		prompts,
		repairs,
		ai: () => ({
			describeSlot: () => ({ modelId: "fake-model" }) as never,
			generateChecked: (async (req: { system: string; prompt: string; check: (r: { text: string }) => { ok: boolean; value?: unknown; problems?: string[] } | Promise<unknown> }, ctx: { customer?: boolean }) => {
				prompts.push({ system: req.system, prompt: req.prompt, customer: ctx.customer });
				for (let i = 0; i < 3; i++) {
					const reply = replies.shift();
					const c = (await req.check({ text: JSON.stringify(reply) })) as { ok: boolean; value?: unknown; problems?: string[] };
					if (c.ok) return { value: c.value };
					repairs.push(c.problems ?? []);
				}
				throw new Error("no good reply");
			}) as never,
		}),
	};
}

const aiPost = (n: number, over: Partial<AiPosts["posts"][number]> = {}): AiPosts["posts"][number] => ({
	n,
	icon: "shirt",
	headline: "Eid Lawn Sale",
	headlineUr: "عید لان سیل",
	line: "20% off every lawn suit",
	lineUr: "ہر لان سوٹ پر 20% رعایت",
	captionEn: "Lawn suits for Eid at Rs 2,500. Send us a message on WhatsApp.",
	captionUr: "عید کے لیے لان سوٹ، 2500 روپے۔ واٹس ایپ پر میسج کریں۔",
	hashtags: ["#Eid Sale", "#Lahore"],
	...over,
});

async function setup(replies: unknown[] = []) {
	const root = tempDir();
	const d = openFile(join(root, "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	const orders = createOrders({ repos, db: () => d });
	const rendered: PageInput[] = [];
	const opened: string[] = [];
	const ai = fakeAi(replies);
	const social = createSocialService({
		repos,
		workChanged: () => {},
		ai: ai.ai,
		render: () => ({
			png: async (page: PageInput) => {
				rendered.push(page);
				return { bytes: Buffer.from("png"), width: 1080, height: 1080, title: page.title };
			},
		}),
		dirFor: (id) => {
			const dir = join(root, "customers", id);
			mkdirSync(dir, { recursive: true });
			return dir;
		},
		openFile: async (p) => void opened.push(p),
	});
	const o = orders.create({ customerName: "Noor Fabrics", customerContact: "0300 1234567", service: "social-posts", request: "Eid posts for my shop", pricePkr: 3000 });
	return { social, orders, o, root, rendered, opened, ai };
}

describe("social posts service (TASK-081)", () => {
	it("refuses other services and starts from the order's customer name", async () => {
		const { social, orders, o } = await setup();
		expect(social.get(o.id).work.shopName).toBe("Noor Fabrics");
		const cv = orders.create({ customerName: "Ali", customerContact: null, service: "cv", request: "", pricePkr: 500 });
		expect(() => social.get(cv.id)).toThrow(/not a social posts order/);
	});

	it("the AI writes each post; a wrong price is sent back for repair; the phone is never in the prompt", async () => {
		const bad = { posts: [aiPost(1, { captionEn: "Lawn suits at Rs 1,999 only." }), aiPost(2, { captionEn: "New shoes. Visit us.", line: "Kids' shoes", lineUr: "بچوں کے جوتے", captionUr: "نئے جوتے۔", headline: "New Shoes" })] };
		const good = { posts: [aiPost(1), aiPost(2, { captionEn: "New kids' shoes at Rs 1,800. Visit us.", line: "Kids' shoes", lineUr: "بچوں کے جوتے", captionUr: "نئے جوتے، 1800 روپے۔", headline: "New Shoes" })] };
		const { social, o, ai } = await setup([bad, good]);
		social.save(o.id, work({ posts: parseTopics("Eid sale on lawn suits, 20% off | 2500\nNew kids' shoes | 1800").map((t) => ({ ...post(), ...t, headline: "", headlineUr: "" })) }));
		const v = await social.write(o.id);
		expect(ai.repairs[0]?.join("\n")).toMatch(/Post 1 English caption has Rs 1,999, but its price is Rs 2,500/);
		expect(v.work.posts.map((p) => [p.headline, p.price])).toEqual([
			["Eid Lawn Sale", 2500],
			["New Shoes", 1800],
		]);
		expect(v.work.posts[0]!.hashtags).toEqual(["EidSale", "Lahore"]);
		expect(v.model).toBe("fake-model");
		expect(v.blockers).toEqual([]);
		expect(ai.prompts[0]!.customer).toBe(true);
		expect(ai.prompts[0]!.prompt).not.toContain("0300");
		expect(ai.prompts[0]!.prompt).toContain("Price: Rs 2,500 (the only amount allowed in this post)");
	});

	it("Make writes one PNG per post and the captions file, and opens only its own files", async () => {
		const { social, o, root, rendered, opened } = await setup();
		social.save(o.id, work({ posts: [post(), post({ topic: "Shoes", price: null, captionEn: "New shoes.", captionUr: "نئے جوتے۔", lineUr: "", line: "" })] }));
		const v = await social.make(o.id);
		expect(v.files.map((f) => f.name)).toEqual(["Post 1 - Noor Fabrics.png", "Post 2 - Noor Fabrics.png", "Captions - Noor Fabrics.txt"]);
		expect(rendered).toHaveLength(2);
		const txt = readFileSync(join(root, "customers", o.id, "Captions - Noor Fabrics.txt"), "utf8");
		expect(txt.charCodeAt(0)).toBe(0xfeff);
		expect(txt).toContain("Urdu caption:");
		await social.open(o.id, "Post 2 - Noor Fabrics.png");
		expect(opened).toEqual([join(root, "customers", o.id, "Post 2 - Noor Fabrics.png")]);
		await expect(social.open(o.id, "..\\..\\rozi.db")).rejects.toThrow(/did not make/);
		expect(existsSync(join(root, "customers", o.id, "Post 1 - Noor Fabrics.png"))).toBe(true);
	});

	it("Make refuses an edited price that does not match, and a delivered or cancelled order", async () => {
		const { social, orders, o } = await setup();
		social.save(o.id, work({ posts: [post({ captionEn: "Now Rs 2,000 only." })] }));
		await expect(social.make(o.id)).rejects.toThrow(SocialError);
		orders.cancel(o.id);
		expect(() => social.save(o.id, work())).toThrow(/cancelled/);
	});

	it("the channels exist", () => {
		expect(Object.values(socialChannels).map((c) => c.name)).toEqual(["social:get", "social:save", "social:write", "social:preview", "social:make", "social:open"]);
	});
});
