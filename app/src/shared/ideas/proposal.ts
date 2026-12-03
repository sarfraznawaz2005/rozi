import { z } from "zod";
import { normalizeText } from "../ways/policy";

/**
 * Proposal drafts (TASK-139). The model returns the draft, its claims about the owner with their source words, and
 * its gaps. Code decides "no invented facts": it checks the SOURCE of each claim, not its truth.
 * - Every claim's source must be found in the owner's facts (normalizeText, as for 7A/7B quotes).
 * - Numbers, links and emails in the draft must be in the job post or the owner's facts.
 * - A first-person sentence about past work or what the owner has must be a listed claim with a found source,
 *   or hold an [ADD: ...] gap.
 * - No "no AI" or "100% human" lines, and no AI rule statements.
 */

export const ProposalOut = z.object({
	text: z.string().trim().min(40).max(2500),
	claims: z.array(z.object({ sentence: z.string().trim().min(1).max(600), source: z.string().trim().min(1).max(600) })).max(15),
	gaps: z.array(z.string().trim().max(200)).max(15),
});
export type ProposalOut = z.infer<typeof ProposalOut>;

const GAP = /\[ADD:[^\]]*\]/gi;
const sentences = (t: string) =>
	t
		.replace(GAP, (g) => g.replace(/[.!?]/g, " "))
		.split(/(?<=[.!?])\s+|\n+/)
		.map((s) => s.trim())
		.filter(Boolean);

/** A sentence about the owner: first person anywhere in it. */
const FIRST_PERSON = /\b(?:i|i'm|i've|i'd|i'll|me|my|mine|we|we've|we're|our|us)\b/i;
/** Words that claim past work, skills or proof. In a sentence about the owner each must be in the owner's facts. */
const EXPERIENCE_WORDS =
	/\b(?:built|made|worked|delivered|completed|developed|created|fixed|designed|launched|helped|shipped|managed|handled|experienced?|experiences|years?|clients?|customers|portfolio|projects?|certified|certificates?|reviews?|ratings?|rated|expert|specialist|speciali[sz]e[ds]?|background|agency|team)\b/gi;
export const NO_AI = /\b(?:no|without|zero|not\s+using|never\s+use)\s+(?:any\s+)?(?:ai|a\.i\.|chatgpt|gpt)\b|\bai[- ]free\b|\b100\s*%\s*human\b|\bhand[- ]?written\b|\bwritten\s+by\s+(?:a\s+)?human\b|\bai\s+(?:is|isn't|is not)\s+(?:allowed|banned|forbidden|permitted)\b/i;
const LINK = /\bhttps?:\/\/[^\s)\]]+|\bwww\.[^\s)\]]+|\b[a-z0-9-]+\.(?:com|net|org|io|dev|app|me|pk)\b(?:\/[^\s)\]]*)?/gi;
const EMAIL = /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g;
const NUM = /\d+(?:[.,]\d+)*/g;

const norm = (s: string) => normalizeText(s);
const numsIn = (s: string) => new Set((s.replace(/,(?=\d{3}\b)/g, "").match(NUM) ?? []).map((x) => Number(x.replace(/,/g, ""))));

export interface DraftCheck {
	ok: boolean;
	problems: string[];
	gaps: string[];
}

export function checkDraft(d: ProposalOut, jobText: string, ownerFacts: string): DraftCheck {
	const problems: string[] = [];
	const facts = norm(ownerFacts);
	const both = `${jobText}\n${ownerFacts}`;
	const bothNorm = norm(both).replace(/\s+/g, "");
	const text = d.text;
	const textNorm = norm(text);

	// 1. Each claim: in the draft, with its source found in the owner's facts.
	const proven = new Set<string>();
	for (const c of d.claims) {
		if (!textNorm.includes(norm(c.sentence))) problems.push(`The claim "${c.sentence.slice(0, 80)}" is not a sentence of the draft.`);
		else if (!facts || norm(c.source).length < 4 || !facts.includes(norm(c.source))) problems.push(`The claim "${c.sentence.slice(0, 80)}" has no source in the owner's facts ("${c.source.slice(0, 60)}" was not found). Remove it or write an [ADD: ...] gap.`);
		else proven.add(norm(c.sentence));
	}

	// 2. A sentence about the owner (first person, in any word order): each experience word and each number in it must
	//    be in the owner's facts. The job post is not a source for these, and a gap does not excuse the other words.
	const factNums = numsIn(ownerFacts);
	for (const s of sentences(text.replace(GAP, " "))) {
		if (!FIRST_PERSON.test(s)) continue;
		const words = [...new Set((s.match(EXPERIENCE_WORDS) ?? []).map((w) => w.toLowerCase()))];
		const missing = words.filter((w) => !facts.includes(w));
		const hasExperience = words.length > 0;
		// Numbers in a sentence about the owner's past or skills must be the owner's; a price or time from the job is fine elsewhere.
		const badNums = hasExperience ? [...numsIn(s)].filter((x) => !factNums.has(x)) : [];
		if (missing.length || badNums.length)
			problems.push(`"${s.slice(0, 100)}" says something about the owner that is not in the owner's facts (${[...missing, ...badNums.map(String)].join(", ")}). Use only the owner's facts, or write an [ADD: ...] gap without the claim.`);
	}

	// 3. Numbers, links and emails come from the job post or the owner's facts.
	const plain = text.replace(GAP, " ");
	const known = numsIn(both);
	for (const x of numsIn(plain)) if (!known.has(x)) problems.push(`The number ${x} is not in the job post or the owner's facts.`);
	for (const raw of [...(plain.match(LINK) ?? []), ...(plain.match(EMAIL) ?? [])]) {
		// A sentence's full stop or comma is not part of the link.
		const m = raw.replace(/[.,;:!?'"]+$/, "");
		const k = norm(m).replace(/\s+/g, "").replace(/^https?:\/\//, "").replace(/\/$/, "");
		if (!bothNorm.includes(k)) problems.push(`The link or address "${m}" is not in the job post or the owner's facts.`);
	}

	// 4. No AI claims either way.
	if (NO_AI.test(text)) problems.push("Do not say the work is made without AI or by a human only, and do not state the site's AI rule.");

	const gaps = [...new Set(text.match(GAP) ?? [])];
	return { ok: problems.length === 0, problems: [...new Set(problems)], gaps };
}
