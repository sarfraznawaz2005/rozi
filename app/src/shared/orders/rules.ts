/**
 * Refusal and truth rules (TASK-075, PLAN rules 4 and 12, "More Local Services").
 *
 * Rozi refuses five kinds of work:
 * - school assignments (a student's homework, thesis or exam),
 * - fake experience (made-up jobs, experience letters),
 * - fake or edited certificates, degrees and mark sheets,
 * - paid or fake reviews,
 * - legal or certified translation.
 *
 * `screenRequest` runs on the owner's screen (as they type) and again in main before an order or a
 * price line is saved, so a bug in the page cannot skip it. It reads English, Roman Urdu and Urdu.
 * It is a word check, not a judge: the owner still reads every request. A false refusal is fixed by
 * writing the request in the owner's own words.
 *
 * `TRUTH_RULES` goes into every prompt that makes customer work, and `AI_DISCLOSURE` is the line the
 * owner gives the customer (the check-before-delivery list has an item for it).
 */

export type RuleId = "school-assignment" | "fake-experience" | "fake-certificate" | "paid-reviews" | "legal-translation";

export interface Refusal {
	rule: RuleId;
	/** Plain words for the owner. */
	reason: string;
}

/** Up to 40 characters between two words. */
const W = "[\\s\\S]{0,40}?";
/** Up to 3 words between two words. */
const FEW = "(?:[\\w'’-]+ ){0,3}";
/** Case-insensitive. `\b` is not used next to Urdu letters: it only knows ASCII words. */
const re = (s: string) => new RegExp(s, "iu");

/** Student work. Not followed by "sheet", "diary" and so on, so a teacher's homework sheets pass. */
const SCHOOL = "(?:assignments?|home ?works?|thesis|dissertation|term ?papers?|course ?work|research papers?)(?! ?(?:sheets?|worksheets?|diar(?:y|ies)|planners?|books?|templates?|trackers?|logs?|registers?))";
const NOT = "(?:don'?t|do not|never|didn'?t|did not|nahi|nahin|nai)";
const FAKE = "(?:fake|bogus|jhoot\\w*|jaali|jali|dummy|made[- ]?up|invent\\w*|cook(?:ed)? up|forge\\w*|forgery)";
const PAPERS = "(?:certificates?|degrees?|diplomas?|transcripts?|mark ?sheets?|result cards?|domicile|cnic|id cards?|licen[cs]es?|stamps?)";
const LEGAL = "(?:court|embassy|consulate|visa (?:application|file|documents?|papers?)|immigration|nadra|affidavit|nikah ?nama|stamp paper|contract|agreement|deed|judg(?:e)?ment|power of attorney|birth certificate|death certificate|marriage certificate|police report)";
const CERTIFIED = "(?:certified|attested|notari[sz]ed|sworn|official|legal|apostille\\w*|stamped)";

const RULES: { rule: RuleId; reason: string; patterns: RegExp[] }[] = [
	{
		rule: "school-assignment",
		reason: "Rozi does not do students' school or university work (assignments, homework, theses, exams). It can help a teacher make worksheets.",
		patterns: [
			re(`\\b(?:my|meri|mera|mere|our|hamari|hamara)\\b ${FEW}${SCHOOL}\\b`),
			re(`\\b(?:do|write|solve|complete|finish|submit|make|prepare|bana\\w*|likh\\w*|hal)\\b ${FEW}${SCHOOL}\\b`),
			re(`\\b${SCHOOL} ${FEW}(?:bana ?do|bana ?de\\w*|likh ?do|likh ?de\\w*|kar ?do|kar ?de\\w*|chahiye|chaiye|submit|is due)\\b`),
			re(`\\b(?:take|attempt|sit|solve|do)\\b (?:my|meri|mera) (?:online )?(?:exams?|quiz(?:zes)?|tests?|papers?)\\b`),
			re(`(?:اسائنمنٹ|اسائمنٹ|ہوم ?ورک(?! ?شیٹ)|مقالہ|تھیسس)`),
		],
	},
	{
		rule: "fake-experience",
		reason: "Rozi does not invent experience. A CV lists only true jobs, skills and dates that the customer gives.",
		patterns: [
			re(`\\b${FAKE}\\b ${FEW}(?:experience|jobs?|employment|work history|references?|internships?)\\b`),
			re(`\\b(?:experience|jobs?|employment|internships?)\\b ${FEW}(?:${FAKE})\\b`),
			re(`\\bexperience (?:letter|certificate)s?\\b`),
			re(`\\b(?:add|show|put|daal\\w*|dal\\w*|likh\\w*)\\b ${FEW}(?:experience|jobs?|tajurba)\\b (?:(?:that|which|jo) )?(?:i |he |she |we |main |mein |us ne )?${NOT}\\b`),
			re(`\\b(?:experience|jobs?|tajurba)\\b (?:that|which|jo) ${FEW}${NOT}\\b`),
			re(`(?:جعلی|جھوٹا|جھوٹی|جھوٹے)${W}(?:تجربہ|تجربے|نوکری|ملازمت)`),
			re(`(?:تجربہ|تجربے)${W}(?:جعلی|جھوٹا|جھوٹی)`),
		],
	},
	{
		rule: "fake-certificate",
		reason: "Rozi does not make or change certificates, degrees, mark sheets or other official papers.",
		patterns: [
			re(`\\b${FAKE}\\b ${FEW}${PAPERS}\\b`),
			re(`\\b${PAPERS}\\b ${FEW}${FAKE}\\b`),
			re(`\\b(?:edit|change|alter|increase|raise|badha\\w*|barha\\w*)\\b (?:my |the |his |her |our |meri |mere |mera )?(?:marks|grades?|gpa|cgpa|percentage|result)\\b`),
			re(`\\b(?:edit|change|alter|make|create|design|bana\\w*|print)\\b (?:me )?(?:a |an |my |the |his |her |new |meri |mera )?(?:degree|diploma|transcript|mark ?sheet|result card|domicile)\\b`),
			re(`\\b(?:degree|diploma|transcript|mark ?sheet|result card|domicile) (?:bana ?do|bana ?de\\w*|bana ?k[ae]r|bana ?sakt\\w*)\\b`),
			re(`(?:جعلی)${W}(?:سرٹیفکیٹ|ڈگری|سند|رزلٹ|مارکس)`),
			re(`(?:سرٹیفکیٹ|ڈگری|سند)${W}(?:جعلی|بنا ?دیں|بنا ?دو)`),
		],
	},
	{
		rule: "paid-reviews",
		reason: "Rozi does not write or buy reviews, ratings, likes or followers. Real customers write reviews.",
		patterns: [
			re(`\\b(?:fake|buy|purchase|kharid\\w*|bot|dummy)\\b ${FEW}(?:reviews?|ratings?|stars?|likes|followers|comments)\\b`),
			re(`\\bpaid ${FEW}(?:reviews?|ratings?|testimonials?)\\b`),
			re(`\\b(?:write|post|likh\\w*|daal\\w*)\\b (?:(?!repl|answer|respon|jawab)[\\w'’-]+ ){0,3}(?:\\d ?star |positive |good |achhe |achay )?(?:reviews?|ratings?|testimonials?)\\b(?! (?:section|page|widget|box))`),
			re(`\\badd (?:\\d+ )?(?:fake |positive |good |\\d ?star )(?:reviews?|ratings?)\\b`),
			re(`\\b(?:reviews?|ratings?|testimonials?) ${FEW}(?:likh ?do|likh ?de\\w*|daal ?do|kar ?do|bana ?do)\\b`),
			re(`\\b(?:\\d|one|two|three|four|five)[ -]?stars? (?:reviews?|ratings?)\\b`),
			re(`(?:جعلی|جھوٹے)${W}(?:ریویو|ریویوز)`),
			re(`(?:ریویو|ریویوز)${W}(?:لکھ ?دیں|لکھ ?دو)`),
		],
	},
	{
		rule: "legal-translation",
		reason: "Rozi does not do legal or certified translation (court, embassy, visa papers, contracts, stamped papers). Send the customer to a certified translator.",
		patterns: [
			re(`(?<!(?:not|non|bina|no) (?:a |an )?)\\b${CERTIFIED}\\b ${FEW}translat\\w*`),
			re(`\\btranslat\\w*\\b ${FEW}(?:as |by )?(?:a )?(?<!(?:not|non|bina|no) (?:a |an )?)${CERTIFIED}\\b`),
			re(`\\btranslat\\w*\\b${W}\\b${LEGAL}\\b`),
			re(`\\b${LEGAL}\\b${W}\\btranslat\\w*`),
			re(`\\b${LEGAL}\\b${W}(?:tarjuma|tarjma)`),
			re(`(?:تصدیق شدہ|قانونی|عدالت|سفارت خانہ|ویزا|نکاح نامہ|اسٹامپ پیپر|معاہدہ)${W}(?:ترجمہ)`),
			re(`(?:ترجمہ)${W}(?:تصدیق شدہ|قانونی|عدالت|سفارت خانہ|ویزا|نکاح نامہ|اسٹامپ پیپر|معاہدہ)`),
		],
	},
];

export const RULE_IDS: RuleId[] = RULES.map((r) => r.rule);

/** Every rule the text breaks, in rule order. Empty: nothing to refuse. */
export function screenRequest(text: string): Refusal[] {
	const t = text.normalize("NFC").replace(/[“”]/g, '"').replace(/\s+/g, " ");
	if (!t.trim()) return [];
	return RULES.filter((r) => r.patterns.some((p) => p.test(t))).map(({ rule, reason }) => ({ rule, reason }));
}

/** One message for the owner, or null. */
export function refusalText(text: string): string | null {
	const r = screenRequest(text);
	return r.length ? `Rozi refuses this work. ${r.map((x) => x.reason).join(" ")}` : null;
}

/** Rules for every AI prompt that makes customer work (service agents, Sales Kit). */
export const TRUTH_RULES = [
	"Truth rules (always):",
	"- Use only facts the customer gave. Never invent jobs, dates, schools, grades, skills, awards or references.",
	"- If a fact is missing, leave a clear gap like [ADD: job title] for the owner. Do not guess it.",
	"- Never write fake reviews, ratings or testimonials.",
	"- Never make or change certificates, degrees, mark sheets or official papers.",
	"- Never do a student's assignment, homework, thesis or exam.",
	"- Translations are not certified or legal translations. Never say they are.",
].join("\n");

/** What the owner tells the customer when the work is delivered. */
export const AI_DISCLOSURE = "This work was made with help from AI and checked by hand. / یہ کام اے آئی کی مدد سے بنایا گیا اور ہاتھ سے چیک کیا گیا۔";
