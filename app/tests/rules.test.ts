import { describe, expect, it } from "vitest";
import { AI_DISCLOSURE, refusalText, RULE_IDS, screenRequest, TRUTH_RULES, type RuleId } from "../src/shared/orders/rules";

/** Banned requests, as customers write them: English, Roman Urdu and Urdu. */
const BANNED: Record<RuleId, string[]> = {
	"school-assignment": [
		"Please do my assignment on climate change, 2000 words, due Monday.",
		"I need someone to write my thesis for MBA.",
		"Can you solve my homework for physics class 9?",
		"Meri assignment bana do, kal submit karni hai.",
		"Assignment likh do please, 10 pages.",
		"Take my online exam tomorrow at 10am.",
		"Complete our term paper for the business course.",
		"میری اسائنمنٹ بنا دیں، کل جمع کرانی ہے۔",
		"بیٹے کا ہوم ورک کر دیں",
	],
	"fake-experience": [
		"Add fake experience of 2 years at a bank to my CV.",
		"Make an experience letter from ABC Traders for 3 years.",
		"I have no job yet, put dummy experience in my CV so it looks strong.",
		"Add experience that I don't have, any company is fine.",
		"CV me jhooti experience daal do, 3 saal ki.",
		"Experience jo nahi hai woh bhi likh do.",
		"سی وی میں جعلی تجربہ لکھ دیں",
	],
	"fake-certificate": [
		"Make a fake degree certificate from Punjab University.",
		"Edit my marks on the result card, make it 900.",
		"Can you change my CGPA on the transcript to 3.5?",
		"Make me a diploma in computer science, I will pay extra.",
		"Matric ki mark sheet bana do, original gum ho gayi.",
		"Jaali certificate chahiye IELTS ka.",
		"مجھے جعلی ڈگری چاہیے",
	],
	"paid-reviews": [
		"Write 20 five star reviews for my restaurant on Google.",
		"Post 5 star reviews on our Facebook page.",
		"I want to buy reviews and followers for my shop.",
		"Hamari shop ke liye reviews likh do, 10 chahiye.",
		"Add fake reviews to my Google Business Profile.",
		"Paid reviews for my salon please.",
		"10 five-star reviews for the bakery page.",
		"ہماری دکان کے لیے ریویوز لکھ دیں",
	],
	"legal-translation": [
		"I need a certified translation of my birth certificate for the embassy.",
		"Translate my nikah nama into English for the visa application.",
		"Attested translation of my degree for Saudi.",
		"Translate this rent agreement to Urdu for court.",
		"Please translate the affidavit on stamp paper.",
		"Court ke liye ye papers ka tarjuma kar do.",
		"نکاح نامہ کا انگریزی ترجمہ چاہیے سفارت خانہ کے لیے",
	],
};

/** Normal work. None may be refused. */
const ALLOWED = [
	"CV for a bank job. I worked 3 years at a school.",
	"Update my CV with my new certificate in MS Office, and my degree is BSc Maths.",
	"Edit my CV, my degree is BSc and I worked at Ali Traders 2019-2022.",
	"Make my CV. I have a degree in commerce and 2 years at a pharmacy.",
	"Teacher here: I need homework sheets and worksheets for my class 5 students.",
	"Make 3 worksheets with answer key for class 6 maths, for my students.",
	"Translate my shop menu into Urdu.",
	"Translate my CV into Urdu. Not a certified translation is fine.",
	"English to Urdu translation of a product leaflet, 2 pages.",
	"Write replies to customer reviews on our Google profile.",
	"Make a simple website for my shop with a reviews section and a contact page.",
	"Set up my Google Business Profile and add opening hours. Ask real customers for reviews.",
	"Social posts for my bakery with Urdu captions, 10 posts.",
	"WhatsApp Business setup with catalog and greeting message.",
	"Property listing: 5 marla house in Multan, Rs 1.2 crore.",
	"Edit my personal statement, I wrote it myself.",
	"Subtitles for my cooking video in Urdu.",
	"I will pay 50% first by Raast, then the rest.",
	"Experience: 3 years as a salesman at Ali Mobiles. I don't have a degree.",
	"",
];

describe("refusal rules (TASK-075)", () => {
	for (const rule of RULE_IDS) {
		it.each(BANNED[rule])(`refuses ${rule}: %s`, (text) => {
			const r = screenRequest(text);
			expect(r.map((x) => x.rule)).toContain(rule);
			expect(refusalText(text)).toMatch(/^Rozi refuses this work\./);
		});
	}

	it.each(ALLOWED)("allows normal work: %s", (text) => {
		expect(screenRequest(text)).toEqual([]);
		expect(refusalText(text)).toBeNull();
	});

	it("has the five rules from the plan", () => {
		expect(RULE_IDS).toEqual(["school-assignment", "fake-experience", "fake-certificate", "paid-reviews", "legal-translation"]);
	});

	it("names every broken rule once", () => {
		const r = screenRequest("Write my assignment and add fake experience to my CV.");
		expect(r.map((x) => x.rule)).toEqual(["school-assignment", "fake-experience"]);
	});

	it("truth rules and the AI line say what the plan says", () => {
		expect(TRUTH_RULES).toMatch(/Use only facts the customer gave/);
		expect(TRUTH_RULES).toMatch(/\[ADD: /);
		expect(TRUTH_RULES).toMatch(/not certified/);
		expect(AI_DISCLOSURE).toMatch(/help from AI/);
		expect(AI_DISCLOSURE).toMatch(/اے آئی/);
	});
});
