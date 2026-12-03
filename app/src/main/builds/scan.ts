import { removePakistanIds } from "../privacy/pii";
import { hasKnownSecret } from "../security/redact";

/**
 * The safety scan of build files before the owner sees "Approve" and before export (TASK-186).
 * Finds secrets, CNIC and Pakistan phone numbers, emails and card numbers. Reports the file and line, never the value.
 * Web links are taken out first, so long ids in evidence links are not read as phone numbers.
 */
export const SECRET_FORMATS: [RegExp, string][] = [
	[/\bsk-[A-Za-z0-9_-]{16,}/, "an API key"],
	[/\bAIza[0-9A-Za-z_-]{30,}/, "a Google API key"],
	[/\bgh[pousr]_[A-Za-z0-9]{30,}/, "a GitHub token"],
	[/\bxox[abposr]-[A-Za-z0-9-]{10,}/, "a Slack token"],
	[/\bAKIA[0-9A-Z]{16}\b/, "an AWS key"],
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"],
	[/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{20,}/, "a login header"],
	// key = "long random value": needs letters and digits, 16+ characters, so "password = form.value" is not a hit.
	[/\b(api[_-]?key|apikey|secret|token|password|passwd|client[_-]?secret)["']?\s*[:=]\s*["']?(?=[A-Za-z0-9_\-+/=]*\d)(?=[A-Za-z0-9_\-+/=]*[A-Za-z])[A-Za-z0-9_\-+/=]{16,}/i, "a secret value"],
];
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const CARD = /\b(?:\d[ -]?){13,19}\b/;
const URL = /\b(?:https?:\/\/|www\.)[^\s<>)\]"'`]+/gi;

function luhn(digits: string): boolean {
	let sum = 0;
	for (let i = 0; i < digits.length; i++) {
		let n = Number(digits[digits.length - 1 - i]);
		if (i % 2) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
		sum += n;
	}
	return digits.length >= 13 && sum % 10 === 0;
}

export function scanFile(name: string, text: string): string[] {
	const out: string[] = [];
	if (hasKnownSecret(text)) out.push(`${name}: holds a key or token saved in Rozi.`);
	text.split(/\r?\n/).forEach((raw, i) => {
		const at = `${name} line ${i + 1}`;
		for (const [re, what] of SECRET_FORMATS) if (re.test(raw)) out.push(`${at}: looks like ${what}.`);
		const line = raw.replace(URL, " ");
		const ids = removePakistanIds(line);
		if (ids.cnic) out.push(`${at}: looks like a CNIC number.`);
		if (ids.phone) out.push(`${at}: looks like a phone number.`);
		const mail = EMAIL.exec(line)?.[0];
		if (mail && !/@example\.(com|org|net)$/i.test(mail)) out.push(`${at}: has an email address.`);
		const card = CARD.exec(line)?.[0].replace(/\D/g, "");
		if (card && luhn(card)) out.push(`${at}: looks like a card number.`);
	});
	return out;
}

export function scanFiles(files: Record<string, string>): { ok: boolean; problems: string[] } {
	const problems = Object.entries(files).flatMap(([n, t]) => scanFile(n, t));
	return { ok: problems.length === 0, problems };
}
