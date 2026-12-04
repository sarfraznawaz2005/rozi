import { join } from "node:path";
import { app } from "electron";
import { ListingOut } from "@shared/listings/listing";
import { ai } from "../ai";
import { createSkillStore } from "../agents/skills";
import { newRunCode, untrustedRules, wrapUntrusted } from "../agents/tools/untrusted";
import { writeLog } from "../app/logger";
import { db } from "../db/connection";
import { repos } from "../db/repos";
import { directAgentCall } from "../ideas/stopped";
import { mailGenerate } from "../mail/ai";
import { createSupport, type ListingFact, type Support } from "../mail/support";

/**
 * The Support agent's wiring (TASK-154). The logic is in mail/support.ts. This file only connects it: the AI goes
 * through mailGenerate alone (private routing and the customer-number scrub; a static test checks this file too),
 * Stop all aborts the call (directAgentCall), and the daily token budget guards every call (the AI service).
 * New mail is decided after each reader run, one mail at a time, at most PER_RUN per run. Mail that was already
 * stored when this feature first ran is not drafted on its own: the owner clicks "Draft reply" for it.
 */
export const PER_RUN = 10;
/** After this many failed tries on the same mail, it goes to the owner instead of blocking the others. */
export const MAX_TRIES = 3;
const SINCE_KEY = "mail.support.since";

let support: Support | null = null;
let skills: ReturnType<typeof createSkillStore> | null = null;
let busy: Promise<void> | null = null;
let lastProblem: string | null = null;
const tries = new Map<string, number>();
const listeners: (() => void)[] = [];

export function onSupportChanged(fn: () => void): void {
	listeners.push(fn);
}
const changed = () => {
	for (const fn of listeners) fn();
};

/** Public facts of live listings only: name, price, link, the one-line summary and what is inside. */
function liveFacts(): ListingFact[] {
	const rows = db().prepare("SELECT body, price_cents, store_url FROM listings WHERE status = 'live' ORDER BY live_at DESC LIMIT 20").all() as { body: string; price_cents: number; store_url: string | null }[];
	const out: ListingFact[] = [];
	for (const r of rows) {
		const b = ListingOut.safeParse(JSON.parse(r.body));
		if (!b.success) continue;
		out.push({ name: b.data.name, price: r.price_cents === 0 ? "free" : `$${(r.price_cents / 100).toFixed(2)}`, url: r.store_url, summary: `${b.data.summary} Inside: ${b.data.whatYouGet.join("; ")}.` });
	}
	return out;
}

export function supportAgent(): Support {
	skills ??= createSkillStore(join(app.getAppPath(), "skills"));
	const store = skills;
	support ??= createSupport({
		getDb: db,
		generate: (req) => directAgentCall((signal) => mailGenerate(ai(), req, { purpose: "mail.support", abortSignal: signal, maxOutputTokens: 1500 })),
		skills: (base) => store.systemFor("support", base),
		untrusted: { newCode: newRunCode, wrap: wrapUntrusted, rules: untrustedRules },
		facts: liveFacts,
		madeBy: () => {
			try {
				const s = ai().describeSlot("main", "private");
				return `AI (${s.providerName}, ${s.modelId})`;
			} catch {
				return "AI";
			}
		},
	});
	return support;
}

/** The owner's answer on a decision (Needs You "Done", or the Inbox buttons). */
export function setReplyState(replyId: string, state: "handled" | "dismissed" | null): void {
	// null: the state already changed (the send gate marked the draft handled); only tell the listeners.
	if (state) supportAgent().setState(replyId, state);
	changed();
}

/** The owner's edit: a new draft row replaces the open one (TASK-156). */
export function editReply(replyId: string, subject: string, body: string): void {
	supportAgent().edit(replyId, subject, body);
	changed();
}

/** True while the agent works through new mail. The Inbox page reloads until it ends. */
export function supportBusy(): boolean {
	return busy !== null;
}

export function supportProblem(): string | null {
	return lastProblem;
}

/** One mail now (the owner's "Draft reply"). Errors go to the caller. */
export async function decideNow(mailId: string) {
	const r = await supportAgent().decide(mailId);
	lastProblem = null;
	changed();
	return r;
}

/** After a reader run: new ok mail, one at a time. A provider, budget or network problem stops the batch. */
export function decideNew(): Promise<void> {
	if (busy) return busy;
	busy = (async () => {
		let since = repos.settings.get<string>(SINCE_KEY);
		if (!since) {
			since = new Date().toISOString();
			repos.settings.set(SINCE_KEY, since);
		}
		const s = supportAgent();
		let drafts = 0;
		let elevated = 0;
		for (const id of s.pending(since, PER_RUN)) {
			try {
				const r = await s.decide(id);
				if (r.outcome === "draft") drafts++;
				else elevated++;
				lastProblem = null;
			} catch (err) {
				const n = (tries.get(id) ?? 0) + 1;
				tries.set(id, n);
				if (n >= MAX_TRIES) {
					s.elevate(id, [`Rozi could not get an AI answer for this email ${n} times (${(err as Error).message}). A person should answer it.`]);
					tries.delete(id);
					elevated++;
				}
				lastProblem = `The Support agent stopped: ${(err as Error).message} Rozi tries again at the next mail check.`;
				writeLog("mail", "warn", `support stopped: ${(err as Error).message}`);
				break;
			}
		}
		if (drafts || elevated) writeLog("mail", "info", `support: ${drafts} drafts, ${elevated} for the owner`);
		changed();
	})().finally(() => {
		busy = null;
	});
	return busy;
}
