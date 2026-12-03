import { describe, expect, it } from "vitest";
import { SCAM_SIGNS, scamCheck, type ScamSign } from "../src/shared/scam/guard";
import { SEED_WAYS } from "../src/shared/ways/seed";

const signs = (t: string) => scamCheck(t).hits.map((h) => h.sign);

// One text per named sign (PLAN section 3): English, Roman Urdu and Urdu where it makes sense.
const CASES: [ScamSign, string[]][] = [
	[
		"upfront-fee",
		[
			"Pay a registration fee of Rs 1,500 to start earning today.",
			"Pehle fees jama karwain phir kaam milega.",
			"رجسٹریشن فیس جمع کروائیں",
		],
	],
	[
		"deposit",
		[
			"Make a small deposit of $20 before you can withdraw your earnings.",
			"Send the minimum deposit to activate your account.",
		],
	],
	[
		"level-up",
		[
			"Level up to VIP 2: pay Rs 5,000 to unlock bigger tasks.",
			"Recharge to upgrade your VIP level and earn more.",
		],
	],
	[
		"fake-balance",
		[
			"Your balance of $340 is frozen until you complete 10 more tasks.",
			"You can withdraw after you invite 5 friends.",
		],
	],
	[
		"paid-engagement",
		[
			"Join our Telegram group and get paid for likes on YouTube.",
			"Earn Rs 50 for each 5-star rating you give.",
		],
	],
	[
		"watch-ads",
		[
			"Watch ads for 10 minutes a day and earn money.",
			"Videos dekho aur paise kamao.",
		],
	],
	[
		"crypto-pool",
		[
			"Join our USDT mining pool with daily profit.",
			"Invest in crypto with our staking plan.",
		],
	],
	["signals", ["Buy our VIP forex signals and trade like a pro."]],
	[
		"referral-bonus",
		["Refer and earn: Rs 500 referral bonus for every friend."],
	],
	[
		"guaranteed-profit",
		[
			"Guaranteed profit of 5% every week.",
			"Daily profit 3% on your package.",
			"یقینی منافع",
		],
	],
	[
		"zero-risk",
		[
			"This is a zero-risk plan.",
			"Bina risk ke kamayi.",
			"Completely risk-free income.",
		],
	],
	[
		"asks-otp",
		[
			"Send us the OTP you just got to verify your account.",
			"Share the 6-digit code from SMS.",
			"او ٹی پی بتائیں",
		],
	],
	[
		"asks-password",
		[
			"Give us your Gmail password so we can set up the account.",
			"Send your ATM PIN to receive the payment.",
			"پاس ورڈ بھیجیں",
		],
	],
	[
		"asks-cnic",
		[
			"Send your CNIC front and back pictures on WhatsApp.",
			"شناختی کارڈ کی کاپی بھیجیں",
		],
	],
];

describe("Scam Guard (TASK-115)", () => {
	it("covers every named sign", () => {
		expect(CASES.map(([s]) => s).sort()).toEqual([...SCAM_SIGNS].sort());
	});

	for (const [sign, texts] of CASES) {
		it(`warns on ${sign}`, () => {
			for (const t of texts) expect(signs(t), t).toContain(sign);
		});
	}

	it("only pay-first signs block; the others warn", () => {
		expect(scamCheck("Pay a joining fee to start earning.").blocked).toBe(true);
		expect(
			scamCheck("Make a small deposit before you can withdraw.").blocked,
		).toBe(true);
		expect(scamCheck("Pay to level up your VIP account.").blocked).toBe(true);
		const warn = scamCheck("Guaranteed profit, zero risk. Send the OTP.");
		expect(warn.hits.length).toBe(3);
		expect(warn.blocked).toBe(false);
	});

	it("normal site rules are not signs", () => {
		for (const t of [
			"Upwork charges freelancers a 10% fee on earnings.",
			"Fiverr keeps a 20% service fee. The minimum withdrawal is $5.",
			"Project fee: the client pays a 5% marketplace fee.",
			"Connects cost $0.15 each.",
			"Payoneer charges $29.95 a year when the account has low activity.",
			"Payouts arrive to your local bank in 3 to 5 days.",
			"Using AI tools is allowed when you disclose it to the client.",
			"A $0.99 withdrawal fee applies to each transfer.",
			"Payoneer charges a 2% processing fee.",
			"The Freelancer Plus membership fee is $20 a month.",
			"We send the deposit to your bank in 3 days.",
			"Upgrade to Seller Plus for a monthly fee.",
			"Verification fee: none. Withdrawals to JazzCash take 1 day.",
			"Payment security: we hold funds in escrow until the client approves.",
			"",
		])
			expect(scamCheck(t).hits, t).toEqual([]);
	});

	it("no seed way trips the guard (no false alarms in the catalog)", () => {
		const bad = SEED_WAYS.flatMap((w) => {
			const text = [
				w.name,
				w.summary,
				w.agentDoes,
				w.ownerDoes,
				w.api,
				w.cost,
				...w.humanSteps,
				...w.countries.map((c) => `${c.reason} ${c.evidenceNote ?? ""}`),
			]
				.filter(Boolean)
				.join("\n");
			const r = scamCheck(text);
			return r.blocked
				? [`${w.id}: ${r.hits.map((h) => `${h.sign} "${h.match}"`).join(", ")}`]
				: [];
		});
		expect(bad).toEqual([]);
	});
});
