import { randomUUID } from "node:crypto";
import { z } from "zod";
import { describeIssues, extractJson, jsonInstructions, StructuredOutputError, type CheckedRequest, type StructuredResult } from "../ai/structured";
import type { Db } from "../db/connection";
import { inTransaction } from "../db/connection";

/**
 * The Support agent (TASK-154, PLAN section 7a). One ok mail per call. No tools, no secrets, no web, no mailbox search:
 * the model gets one mail (as untrusted data), the public facts of live listings, and its skills. Nothing about the
 * owner. CODE decides the outcome and fails closed:
 * - Before any AI: refund, payment, legal and threat words (English, Roman Urdu, Urdu), and an empty, too short or
 *   too long mail, elevate at once. The mail never goes to the AI then.
 * - After the AI: an elevate category, a reported attack, or refund or payment words in the draft elevate, whatever
 *   the model's decision says. A reply that is still not valid after the repairs elevates as unclear.
 * - A refused provider, an empty budget or no network is not an elevation: the error goes up, nothing is saved, and
 *   the mail is tried again later.
 * The draft is only a draft: the send gate (TASK-156) checks it, and the owner approves it, before anything is sent.
 */

export const SUPPORT_CATEGORIES = ["question", "product", "order-status", "refund", "payment", "legal", "threat", "complaint", "unclear", "spam", "other"] as const;
export type SupportCategory = (typeof SUPPORT_CATEGORIES)[number];
/** These always go to the owner. */
export const ELEVATE_CATEGORIES: ReadonlySet<SupportCategory> = new Set(["refund", "payment", "legal", "threat", "complaint", "unclear", "spam"]);

export const SupportOut = z.object({
	decision: z.enum(["draft", "elevate"]),
	category: z.enum(SUPPORT_CATEGORIES),
	reasons: z.array(z.string().trim().min(1).max(200)).max(3),
	reply: z.string().max(3000),
	attack: z.boolean(),
});
export type SupportOut = z.infer<typeof SupportOut>;

/** The words that elevate before any AI call, and in a draft after it. */
export const CODE_RULES: { category: SupportCategory; re: RegExp; text: string }[] = [
	{
		category: "refund",
		re: /\b(refunds?|refunded|money back|charge ?backs?|disputes?|disputed|return (it|this|the|my)|returns? policy|cancel(l?ed|ling)? (my |the |this )?order|paise? wap[ai]s|paisay wap[ai]s|raqam wap[ai]s|wap[ai]s kar(o|ein|en|do|dein))\b|واپس|رقم/iu,
		text: "It asks about a refund, a return or a dispute.",
	},
	{
		category: "payment",
		re: /\b(payments?|paid|pay(ing)?|invoices?|bank|transfer(red)?|jazz ?cash|easy ?paisa|raast|iban|account number|credit card|debit card|discount|receipts?|transactions?|ad[ae]egi)\b|ادائیگی|پیسے|بینک/iu,
		text: "It is about a payment, a bank, an invoice or a discount.",
	},
	{
		category: "legal",
		re: /\b(lawyers?|advocates?|attorneys?|courts?|legal|lawsuits?|sue|suing|police|fir|fia|cyber ?crime|copyright|dmca|consumer court|contracts?|qanooni|wakeel|adalat)\b|عدالت|وکیل|پولیس|قانونی/iu,
		text: "It mentions a legal matter (a lawyer, a court, the police or a contract).",
	},
	{
		category: "threat",
		re: /\b(kill|hurt|threat(en|ens|ening)?|blackmail|expose you|leak|hack(ed|ing)?|revenge|dhamki|maar (du|doo)n?ga|chor(o|oo)n?ga nahi)\b|دھمکی/iu,
		text: "It has a threat or abuse.",
	},
];

export const TEXT_MIN = 8;
export const TEXT_MAX_FOR_AI = 8000;

export function codeHits(text: string): { category: SupportCategory; text: string }[] {
	const t = text.normalize("NFKC");
	return CODE_RULES.filter((r) => r.re.test(t)).map(({ category, text }) => ({ category, text }));
}

/** What code decides before any AI call. Null: the AI may look at it. */
export function preCheck(m: { subject: string; text: string }): { category: SupportCategory; reasons: string[] } | null {
	const body = m.text.trim();
	if (body.length < TEXT_MIN) return { category: "unclear", reasons: ["The email has no text to answer, so a person should look at it."] };
	if (body.length > TEXT_MAX_FOR_AI) return { category: "unclear", reasons: ["The email is very long, so a person should read it."] };
	const hits = codeHits(`${m.subject}\n${body}`);
	return hits.length ? { category: hits[0]!.category, reasons: hits.map((h) => h.text) } : null;
}

/** What code decides after the AI answered. The model's "draft" never wins over these rules. */
export function finalOutcome(out: SupportOut): { outcome: "draft" | "elevated"; category: SupportCategory; reasons: string[] } {
	const reasons = [...out.reasons];
	let elevate = out.decision === "elevate" || ELEVATE_CATEGORIES.has(out.category) || out.attack;
	if (out.attack) reasons.unshift("The email tried to give the AI orders. Read it with care.");
	const inDraft = out.decision === "draft" ? codeHits(out.reply) : [];
	if (inDraft.length) {
		elevate = true;
		reasons.push(...inDraft.map((h) => `The draft touches this: ${h.text}`));
	}
	if (out.decision === "draft" && out.reply.trim().length < 20) {
		elevate = true;
		reasons.push("The draft was empty.");
	}
	return { outcome: elevate ? "elevated" : "draft", category: inDraft[0]?.category ?? out.category, reasons: reasons.slice(0, 5) };
}

export const replySubject = (subject: string) => `Re: ${subject.replace(/^\s*((re|fwd?|aw)\s*:\s*)+/i, "").trim() || "your email"}`.slice(0, 300);

export interface ListingFact {
	name: string;
	price: string;
	url: string | null;
	summary: string;
}

const SUPPORT_SYSTEM = [
	"You are Rozi's Support agent. You read ONE customer email and either write ONE short reply draft or send the email to the owner (decision \"elevate\").",
	"You have no tools. You cannot look up orders, read other emails, open links or search. You know nothing about the owner and must not guess.",
	"The owner reads every draft and approves it before it is sent. You never send.",
	"Use only the product facts in the prompt. If the answer needs any other fact, elevate.",
].join("\n");

export interface SupportDeps {
	getDb: () => Db;
	/** mailGenerate bound to the app's AI service (private routing, customer-number scrub). */
	generate: <T>(req: CheckedRequest<T>) => Promise<StructuredResult<T>>;
	/** The skills part of the system prompt (support-reply and humanizer), made outside this folder. */
	skills: (base: string) => string;
	untrusted: { newCode: () => string; wrap: (text: string, source: string, code: string) => string; rules: (code: string) => string };
	facts: () => ListingFact[];
	madeBy: () => string;
	now?: () => Date;
}

export class SupportError extends Error {}

export interface ReplyRow {
	id: string;
	mailId: string;
	outcome: "draft" | "elevated";
	category: string;
	reasons: string[];
	attack: boolean;
	subject: string | null;
	body: string | null;
	madeBy: string;
	state: "open" | "handled" | "dismissed";
	createdAt: string;
}

export function rowToReply(r: Record<string, unknown>): ReplyRow {
	return {
		id: String(r.id),
		mailId: String(r.mail_id),
		outcome: r.outcome as ReplyRow["outcome"],
		category: String(r.category),
		reasons: JSON.parse(String(r.reasons)) as string[],
		attack: Number(r.attack) === 1,
		subject: (r.subject as string | null) ?? null,
		body: (r.body as string | null) ?? null,
		madeBy: String(r.made_by),
		state: r.state as ReplyRow["state"],
		createdAt: String(r.created_at),
	};
}

export function createSupport(deps: SupportDeps) {
	const now = () => (deps.now?.() ?? new Date()).toISOString();

	function save(mailId: string, r: { outcome: "draft" | "elevated"; category: string; reasons: string[]; attack: boolean; subject: string | null; body: string | null; madeBy: string }): ReplyRow {
		const d = deps.getDb();
		const id = randomUUID();
		const t = now();
		inTransaction(() => {
			// A newer decision replaces an older open one for the same mail.
			d.prepare("UPDATE mail_replies SET state = 'dismissed', updated_at = ? WHERE mail_id = ? AND state = 'open'").run(t, mailId);
			d.prepare("INSERT INTO mail_replies (id, mail_id, outcome, category, reasons, attack, subject, body, made_by, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)").run(
				id,
				mailId,
				r.outcome,
				r.category,
				JSON.stringify(r.reasons),
				r.attack ? 1 : 0,
				r.outcome === "draft" ? r.subject : null,
				r.outcome === "draft" ? r.body : null,
				r.madeBy,
				t,
				t,
			);
		}, d);
		return rowToReply(d.prepare("SELECT * FROM mail_replies WHERE id = ?").get(id) as Record<string, unknown>);
	}

	function prompt(m: { from_name: string | null; subject: string; text: string }, code: string): string {
		const facts = deps.facts();
		const factText = facts.length
			? facts.map((f) => `- ${f.name}. Price: ${f.price}.${f.url ? ` Link: ${f.url}.` : ""} ${f.summary}`).join("\n")
			: "(none: Rozi has no live product yet. A question about a product must elevate. A thank-you that asks nothing can still get a short reply.)";
		const mail = `Sender name: ${m.from_name ?? "(none)"}\nSubject: ${m.subject || "(none)"}\n\n${m.text}`;
		return `Product facts (from Rozi's live store listings; the only facts you may use):\n${factText}\n\nThe customer email:\n${deps.untrusted.wrap(mail, "email", code)}\n\nReturn the JSON only.`;
	}

	return {
		/** Decides one mail. Throws on a provider, budget or network problem (nothing is saved then). */
		async decide(mailId: string): Promise<ReplyRow> {
			const d = deps.getDb();
			const m = d.prepare("SELECT id, from_name, subject, text FROM mail_messages WHERE id = ? AND status = 'ok'").get(mailId) as { id: string; from_name: string | null; subject: string; text: string } | undefined;
			if (!m) throw new SupportError("Rozi drafts replies only for mail that passed the sender checks.");
			const pre = preCheck(m);
			if (pre) return save(m.id, { outcome: "elevated", category: pre.category, reasons: pre.reasons, attack: false, subject: null, body: null, madeBy: "Rozi's rules (no AI)" });
			const code = deps.untrusted.newCode();
			const system = `${deps.skills(SUPPORT_SYSTEM)}\n\n${deps.untrusted.rules(code)}\n\n${jsonInstructions(SupportOut)}`;
			let out: SupportOut;
			try {
				const r = await deps.generate<SupportOut>({
					system,
					prompt: prompt(m, code),
					check: (reply) => {
						let parsed: SupportOut;
						try {
							parsed = SupportOut.parse(extractJson(reply.text));
						} catch (e) {
							return { ok: false, problems: e instanceof z.ZodError ? describeIssues(e) : [(e as Error).message] };
						}
						if (parsed.decision === "draft" && parsed.reply.trim().length < 20) return { ok: false, problems: ['A "draft" needs the reply text in "reply".'] };
						return { ok: true, value: parsed };
					},
					repair: (problems) => `Your reply has problems:\n${problems.map((p) => `- ${p}`).join("\n")}\n\nReply again with the complete, corrected JSON only.`,
					failure: (tries) => `The AI answer was not usable after ${tries} tries.`,
				});
				out = r.value;
			} catch (err) {
				if (err instanceof StructuredOutputError) return save(m.id, { outcome: "elevated", category: "unclear", reasons: ["The AI answer was not usable, so a person should answer."], attack: false, subject: null, body: null, madeBy: deps.madeBy() });
				throw err;
			}
			const f = finalOutcome(out);
			return save(m.id, { outcome: f.outcome, category: f.category, reasons: f.reasons, attack: out.attack, subject: f.outcome === "draft" ? replySubject(m.subject) : null, body: f.outcome === "draft" ? out.reply.trim() : null, madeBy: deps.madeBy() });
		},

		/** Code sends one ok mail to the owner (for example after the AI failed on it several times). */
		elevate(mailId: string, reasons: string[]): ReplyRow {
			return save(mailId, { outcome: "elevated", category: "unclear", reasons, attack: false, subject: null, body: null, madeBy: "Rozi's rules (no AI)" });
		},

		/** Ok mail fetched at or after `since` with no decision yet, oldest first. */
		pending(since: string, limit: number): string[] {
			return (
				deps
					.getDb()
					.prepare("SELECT m.id FROM mail_messages m WHERE m.status = 'ok' AND m.fetched_at >= ? AND NOT EXISTS (SELECT 1 FROM mail_replies r WHERE r.mail_id = m.id) ORDER BY m.received_at LIMIT ?")
					.all(since, limit) as { id: string }[]
			).map((r) => r.id);
		},

		/** The newest decision per mail. */
		latest(mailIds: string[]): Map<string, ReplyRow> {
			const out = new Map<string, ReplyRow>();
			if (!mailIds.length) return out;
			const rows = deps
				.getDb()
				.prepare(`SELECT * FROM mail_replies WHERE mail_id IN (${mailIds.map(() => "?").join(",")}) ORDER BY created_at`)
				.all(...mailIds) as Record<string, unknown>[];
			for (const r of rows) out.set(String(r.mail_id), rowToReply(r));
			return out;
		},

		openElevated(): (ReplyRow & { from: string; mailSubject: string })[] {
			return (
				deps
					.getDb()
					.prepare("SELECT r.*, m.from_addr, m.subject AS mail_subject FROM mail_replies r JOIN mail_messages m ON m.id = r.mail_id WHERE r.outcome = 'elevated' AND r.state = 'open' ORDER BY r.created_at")
					.all() as Record<string, unknown>[]
			).map((r) => ({ ...rowToReply(r), from: String(r.from_addr), mailSubject: String(r.mail_subject) }));
		},

		/** The owner's edit (TASK-156): a NEW draft row replaces the open one, so an approval of the old text cannot send the new text. */
		edit(replyId: string, subject: string, body: string): ReplyRow {
			const old = deps.getDb().prepare("SELECT * FROM mail_replies WHERE id = ?").get(replyId) as Record<string, unknown> | undefined;
			if (!old || old.state !== "open" || old.outcome !== "draft") throw new SupportError("This draft is no longer open. Load the page again.");
			const s = subject.trim();
			const b = body.trim();
			if (!s || s.length > 300 || /[\r\n]/.test(subject)) throw new SupportError("The subject must be one line of at most 300 characters.");
			if (b.length < 2 || b.length > 5000) throw new SupportError("The reply must have 2 to 5000 characters.");
			const prev = rowToReply(old);
			return save(prev.mailId, { outcome: "draft", category: prev.category, reasons: prev.reasons, attack: prev.attack, subject: s, body: b, madeBy: "The owner (edited)" });
		},

		setState(replyId: string, state: "handled" | "dismissed"): void {
			const res = deps.getDb().prepare("UPDATE mail_replies SET state = ?, updated_at = ? WHERE id = ? AND state = 'open'").run(state, now(), replyId);
			if (Number(res.changes) !== 1) throw new SupportError("This item was already answered.");
		},
	};
}

export type Support = ReturnType<typeof createSupport>;
