/**
 * Scam Guard (TASK-115, PLAN section 3 "Scam Guard"). A word check on text the owner pastes or an agent writes:
 * the rule recheck paste, a credential request, and later the 7B paste box and the Market Finder.
 * It reads English, Roman Urdu and Urdu, like the refusal rules (src/shared/orders/rules.ts).
 *
 * - "Pay first" signs (a fee, deposit or level-up payment to earn or withdraw) BLOCK: a way that asks the owner to
 *   pay first is blocked.
 * - Every other sign WARNS: the owner reads the text again.
 * - It is a word check, not a judge. Normal site fees ("a 7% fee", "Connects cost $0.15") are not signs.
 * - Reporting contacts are shown only after they are confirmed from official sources. None is confirmed yet,
 *   so the guard names none.
 */

export type ScamSign =
	| "upfront-fee"
	| "deposit"
	| "level-up"
	| "fake-balance"
	| "paid-engagement"
	| "watch-ads"
	| "crypto-pool"
	| "signals"
	| "referral-bonus"
	| "guaranteed-profit"
	| "zero-risk"
	| "asks-otp"
	| "asks-password"
	| "asks-cnic";

export interface ScamHit {
	sign: ScamSign;
	/** true: the way or idea is blocked (pay first). false: a warning. */
	blocks: boolean;
	/** Plain words for the owner. */
	text: string;
	/** The words that matched, for the owner to find them. */
	match: string;
}

export interface ScamResult {
	hits: ScamHit[];
	blocked: boolean;
}

const re = (s: string) => new RegExp(s, "iu");
const W = "[\\s\\S]{0,60}?";
const PAY =
	"(?:pay|paid|paying|send|deposit|transfer|jama|jamaa|bhej\\w*|ada|adaa|dena|dein|de ?do|karwa\\w*)";
const TO_EARN =
	"(?:to|before|for|then|phir|ke ?baad|tak) (?:you )?(?:can )?(?:join|start|earn|withdraw|activate|register|unlock|get (?:paid|your)|receive|kamana|kamayi|nikal\\w*|withdrawal)";

const SIGNS: {
	sign: ScamSign;
	blocks: boolean;
	text: string;
	patterns: RegExp[];
}[] = [
	{
		sign: "upfront-fee",
		blocks: true,
		text: "It asks you to pay a fee to join, earn or withdraw. Real work does not ask you to pay first. Blocked.",
		patterns: [
			// Fees that exist only to let you in. Normal site fees (withdrawal, processing, membership plans, a client's
			// advance payment) are not signs: a fee word alone never blocks.
			re(`\\b(?:registration|joining|activation|enrol(?:l)?ment|signup|sign-up|unlock|tax clearance) (?:fee|fees|charges?)\\b(?!:? (?:none|no|free|\\$?0)\\b)`),
			// "Pay ... fee ... to start / to withdraw": you pay before you can earn.
			re(`\\b${PAY}\\b${W}\\b(?:fee|fees|charges?)\\b${W}\\b${TO_EARN}`),
			re(`\\b(?:fee|fees)\\b ${W}(?:pehle|pehlay)\\b`),
			re(`\\b(?:pehle|pehlay) (?:payment|fees?|paisay|paise|raqam)\\b`),
			re(`(?:رجسٹریشن فیس|فیس جمع|پہلے (?:ادائیگی|فیس|رقم))`),
		],
	},
	{
		sign: "deposit",
		blocks: true,
		text: "It asks for a deposit before you can earn or withdraw. Blocked.",
		patterns: [
			re(`\\b(?:minimum |security |initial |first )?deposit\\b${W}\\b${TO_EARN}`),
			// "We send the deposit to your bank" is a payout, not a sign: only the owner making a deposit counts.
			re(`\\b(?:make|pay) (?:a |an |the )?(?:small |initial |first |minimum |security )?deposit\\b`),
			re(`(?:رقم جمع کروائیں|ڈپازٹ)`),
		],
	},
	{
		sign: "level-up",
		blocks: true,
		text: 'It asks for a "level up", VIP or upgrade payment to earn more or to withdraw. Blocked.',
		patterns: [
			// "Upgrade to Seller Plus for a monthly fee" is a normal plan: only levels and VIP tiers you pay into count.
			re(`\\b(?:level ?up|vip|unlock (?:level|tier)|upgrade (?:your )?(?:level|vip))\\b${W}\\b(?:pay|deposit|recharge|jama)\\b`),
			re(`\\b(?:pay|recharge|deposit)\\b${W}\\b(?:level ?up|vip)\\b`),
		],
	},
	{
		sign: "fake-balance",
		blocks: false,
		text: "It shows a balance you cannot take out, or pays small amounts first. This is how fake-balance scams start.",
		patterns: [
			re(`\\b(?:balance|earnings|wallet)\\b${W}\\b(?:frozen|locked|on hold until|cannot (?:be )?withdraw\\w*|unlock)\\b`),
			re(`\\bwithdraw\\w*\\b${W}\\b(?:after|once) (?:you )?(?:reach|complete|invite|recharge)\\b`),
			re(`\\b(?:small|first) (?:payouts?|withdrawals?|payments?)\\b${W}\\b(?:trust|then|bigger|larger)\\b`),
		],
	},
	{
		sign: "paid-engagement",
		blocks: false,
		text: "It pays for likes, ratings, follows or clicks, often in a Telegram or WhatsApp group. That is fake engagement and against the sites' rules.",
		patterns: [
			re(`\\b(?:telegram|whatsapp|whats app)\\b${W}\\b(?:likes?|ratings?|reviews?|follows?|followers|subscribe\\w*|clicks?|tasks?)\\b`),
			re(`\\b(?:earn|paid|pay|get|kamao|kamain)\\b${W}\\b(?:per|for (?:each|every)|har)\\b ${W}\\b(?:like|rating|review|follow|subscribe|click|5[- ]star)\\b`),
			re(`\\b(?:like|rate|review|follow|subscribe)\\b ${W}\\b(?:and|aur) (?:earn|get paid|kamao)\\b`),
		],
	},
	{
		sign: "watch-ads",
		blocks: false,
		text: '"Watch ads and earn" apps pay almost nothing and often never pay out.',
		patterns: [
			re(`\\b(?:watch|view|dekh\\w*)\\b ${W}\\b(?:ads?|adverts?|videos?|ishtihar)\\b ${W}\\b(?:earn|money|paise|paisay|kamao|kamain|income)\\b`),
			re(`\\b(?:earn|kamao)\\b ${W}\\b(?:watching|by watching) (?:ads?|videos?)\\b`),
			// Roman Urdu puts the verb last: "videos dekho aur paise kamao".
			re(`\\b(?:ads?|videos?|ishtihar)\\b ${W}\\bdekh\\w*\\b ${W}\\b(?:paise|paisay|kamao|kamain|kamayi|earn)\\b`),
		],
	},
	{
		sign: "crypto-pool",
		blocks: false,
		text: "Crypto pools, mining or staking plans that promise income are a common scam, and their legality in Pakistan is not checked.",
		patterns: [
			re(`\\b(?:crypto|usdt|bitcoin|btc|trx|bnb|mining|staking|liquidity|cloud mining)\\b ${W}\\b(?:pool|plan|package|investment|daily (?:profit|income|return))\\b`),
			re(`\\b(?:invest|investment)\\b ${W}\\b(?:usdt|crypto|bitcoin)\\b`),
		],
	},
	{
		sign: "signals",
		blocks: false,
		text: '"Expert signals" for trading are sold by scammers. Rozi does no trading.',
		patterns: [
			re(`\\b(?:expert|vip|premium|trading|forex|crypto|binary)\\b ${W}\\bsignals?\\b`),
		],
	},
	{
		sign: "referral-bonus",
		blocks: false,
		text: "Income that comes from inviting people (referral bonus) is how pyramid schemes pay.",
		patterns: [
			re(`\\b(?:referral|refer|invite)\\b ${W}\\b(?:bonus|commission|earn|income|reward|friends? and earn)\\b`),
			re(`\\b(?:refer|invite) (?:and|&) earn\\b`),
		],
	},
	{
		sign: "guaranteed-profit",
		blocks: false,
		text: '"Guaranteed profit" is a scam sign. No real work guarantees income.',
		patterns: [
			re(`\\b(?:guaranteed?|assured|fixed|100%|pakka|pakki)\\b ${W}\\b(?:profit|income|returns?|earnings?|munafa|kamayi)\\b`),
			re(`\\b(?:profit|income|returns?|munafa)\\b ${W}\\b(?:guaranteed?|assured)\\b`),
			re(`\\b(?:daily|rozana|weekly) (?:profit|income|munafa|returns?) (?:of )?\\d`),
			re(`(?:منافع کی ضمانت|یقینی منافع|گارنٹی ?شدہ منافع)`),
		],
	},
	{
		sign: "zero-risk",
		blocks: false,
		text: '"Zero risk" or "no risk" is a scam sign.',
		patterns: [
			re(`\\b(?:zero|no|without|bina|baghair)[- ]risk\\b`),
			re(`\\brisk[- ]free\\b`),
			re(`(?:بغیر رسک|بغیر خطرے|کوئی رسک نہیں)`),
		],
	},
	{
		sign: "asks-otp",
		blocks: false,
		text: "It asks for an OTP or a verification code. Never give a code you get by SMS or email to anyone.",
		patterns: [
			re(`\\b(?:otp|one[- ]time (?:password|pin|code)|verification code|sms code|6[- ]digit code)\\b`),
			re(`(?:او ?ٹی ?پی|تصدیقی کوڈ)`),
		],
	},
	{
		sign: "asks-password",
		blocks: false,
		text: "It asks for a password or PIN. Never give a password to anyone. Rozi never stores website passwords.",
		patterns: [
			re(`\\b(?:password|passcode|passphrase|pin code|atm pin|mpin|pin number)\\b`),
			re(`(?:پاس ?ورڈ)`),
		],
	},
	{
		sign: "asks-cnic",
		blocks: false,
		text: "It asks for your CNIC (number, copy or photo). Give it only to an official site you trust, for your own account checks.",
		patterns: [
			re(`\\b(?:cnic|nic number|id card (?:copy|number|picture|photo|front|back)|shanakhti card|shanakhti)\\b`),
			re(`(?:شناختی کارڈ)`),
		],
	},
];

/** Every sign in the text, in the order of the list. Empty text: no hits. */
export function scamCheck(text: string): ScamResult {
	const hits: ScamHit[] = [];
	if (!text.trim()) return { hits, blocked: false };
	for (const s of SIGNS) {
		for (const p of s.patterns) {
			const m = p.exec(text);
			if (m) {
				hits.push({
					sign: s.sign,
					blocks: s.blocks,
					text: s.text,
					match: m[0].slice(0, 120),
				});
				break;
			}
		}
	}
	return { hits, blocked: hits.some((h) => h.blocks) };
}

export const SCAM_SIGNS: readonly ScamSign[] = SIGNS.map((s) => s.sign);
