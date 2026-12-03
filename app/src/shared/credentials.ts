import { z } from "zod";
import { scamCheck, type ScamSign } from "./scam/guard";

/**
 * Credentials (TASK-114, PLAN section 7). An agent asks for access with `request_credential`. The owner sees a form
 * built from that request: who asks (from the saved run, not from the agent's text), why, and the fields. The owner
 * fills it in or declines. Main seals the values; the agent gets only a handle. A broker in main uses the handle
 * for the one service it was given for.
 *
 * The request is agent text, and it may come from a page the agent read. So:
 * - field kinds are a closed list (no agent regex);
 * - website passwords, OTP codes, PINs, card and bank login fields are refused (the owner signs in directly);
 * - the Scam Guard reads the request: pay-first signs and asks for a password, OTP or CNIC refuse it.
 */

export const FIELD_KINDS = ["api-key", "token", "username", "account-id", "text"] as const;
export const FieldKind = z.enum(FIELD_KINDS);
export type FieldKind = z.infer<typeof FieldKind>;

/** What each kind accepts. Secret kinds need 8 characters: shorter values cannot be masked in logs. */
export const KIND_RULES: Record<FieldKind, { label: string; secret: boolean; min: number; max: number; pattern: RegExp; hint: string }> = {
	"api-key": { label: "API key", secret: true, min: 8, max: 500, pattern: /^[\x21-\x7e]+$/, hint: "8 to 500 characters, no spaces." },
	token: { label: "Access token", secret: true, min: 8, max: 4000, pattern: /^[\x21-\x7e]+$/, hint: "8 to 4,000 characters, no spaces." },
	username: { label: "User name", secret: false, min: 1, max: 200, pattern: /^[^\s]+$/, hint: "No spaces." },
	"account-id": { label: "Account ID", secret: false, min: 1, max: 200, pattern: /^[^\s]+$/, hint: "No spaces." },
	text: { label: "Text", secret: false, min: 1, max: 500, pattern: /^[^\n\r]+$/, hint: "One line, up to 500 characters." },
};

/** Field names and labels Rozi never asks for. */
const FORBIDDEN =
	/\b(?:pass(?:word|wd|code|phrase)?|pwd|otp|one[- ]?time|2fa|mfa|totp|pins?|mpin|cvv|cvc|card(?:[ _-]?(?:number|no|num))?|credit|debit|iban|bank|net[ _-]?banking|security[ _-]?(?:question|answer)|verification[ _-]?code|sms[ _-]?code|cnic|seed[ _-]?phrase|recovery[ _-]?(?:code|phrase)|private[ _-]?key)\b|پاس ?ورڈ|او ?ٹی ?پی|شناختی/iu;
/** Scam signs that refuse a request outright (the others only warn the owner). */
const REFUSE_SIGNS: readonly ScamSign[] = ["asks-otp", "asks-password", "asks-cnic"];

const Line = (min: number, max: number) => z.string().trim().min(min).max(max).regex(/^[^\n\r<>]*$/, "One line, no < or >.");

export const CredentialField = z.object({
	name: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "A short name like api_key."),
	label: Line(1, 80),
	kind: FieldKind,
});
export type CredentialField = z.infer<typeof CredentialField>;

export const CredentialRequestBase = z.object({
	service: z.string().regex(/^[a-z0-9][a-z0-9-]{1,39}$/, "A short service name like fiverr-api."),
	why: Line(10, 500),
	fields: z
		.array(CredentialField)
		.min(1)
		.max(5)
		.refine((f) => new Set(f.map((x) => x.name)).size === f.length, "Each field needs its own name."),
});
export type CredentialRequest = z.infer<typeof CredentialRequestBase>;

/** Reasons a request is refused (empty: allowed). Checked by the tool and again in main when the form is built. */
export function requestProblems(r: CredentialRequest): string[] {
	const out: string[] = [];
	for (const f of r.fields) {
		if (FORBIDDEN.test(f.name.replace(/_/g, " ")) || FORBIDDEN.test(f.label))
			out.push(`The field "${f.label}" is not allowed. Rozi never asks for website passwords, codes, PINs, card or bank details: the owner signs in directly.`);
	}
	if (FORBIDDEN.test(r.service.replace(/-/g, " "))) out.push(`The service "${r.service}" is not allowed.`);
	const scam = scamCheck(`${r.service}\n${r.why}\n${r.fields.map((f) => f.label).join("\n")}`);
	for (const h of scam.hits) if (h.blocks || REFUSE_SIGNS.includes(h.sign)) out.push(`Scam Guard: ${h.text}`);
	return [...new Set(out)];
}

/** Scam Guard warnings for the owner (signs that do not refuse the request). */
export function requestWarnings(r: CredentialRequest): string[] {
	return scamCheck(`${r.why}\n${r.fields.map((f) => f.label).join("\n")}`)
		.hits.filter((h) => !h.blocks && !REFUSE_SIGNS.includes(h.sign))
		.map((h) => `Scam Guard: ${h.text}`);
}

/** The request schema the tool uses: the shape and the refusals. */
export const CredentialRequest = CredentialRequestBase.superRefine((r, ctx) => {
	for (const p of requestProblems(r)) ctx.addIssue({ code: "custom", message: p });
});

/**
 * Checks the owner's values against the form. Messages name the field, never the value.
 * Returns the clean values (trimmed) or the problems.
 */
export function checkValues(fields: CredentialField[], values: Record<string, string>): { ok: true; values: Record<string, string> } | { ok: false; problems: string[] } {
	const problems: string[] = [];
	const clean: Record<string, string> = {};
	for (const k of Object.keys(values)) if (!fields.some((f) => f.name === k)) problems.push(`"${k}" is not a field of this form.`);
	for (const f of fields) {
		const rule = KIND_RULES[f.kind];
		const v = (values[f.name] ?? "").trim();
		if (v.length < rule.min || v.length > rule.max || !rule.pattern.test(v)) problems.push(`${f.label}: ${rule.hint}`);
		else clean[f.name] = v;
	}
	return problems.length ? { ok: false, problems } : { ok: true, values: clean };
}

/** The form the owner sees (part of a Needs You item). No values. */
export const CredentialForm = z.object({
	/** The waiting tool call. */
	requestId: z.string(),
	service: z.string(),
	why: z.string(),
	/** The agent of the run, from the saved run. */
	asker: z.string(),
	fields: z.array(CredentialField.extend({ secret: z.boolean(), hint: z.string() })),
	warnings: z.array(z.string()),
	/** Why the request is refused; the owner can only decline it. */
	problems: z.array(z.string()),
});
export type CredentialForm = z.infer<typeof CredentialForm>;

/** One saved credential, as the Credentials page shows it. Never the values. */
export const CredentialInfo = z.object({
	id: z.string(),
	service: z.string(),
	why: z.string(),
	fields: z.array(CredentialField),
	askedBy: z.string(),
	runId: z.string().nullable(),
	createdAt: z.string(),
	lastUsedAt: z.string().nullable(),
});
export type CredentialInfo = z.infer<typeof CredentialInfo>;

export const HANDLE_RE = /^cred_[0-9a-f-]{36}$/;
export const REQUEST_CREDENTIAL_TOOL = "request_credential";
