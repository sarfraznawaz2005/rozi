import { CredentialRequestBase, KIND_RULES, REQUEST_CREDENTIAL_TOOL, requestProblems, requestWarnings, type CredentialForm } from "@shared/credentials";
import { ASK_OWNER_TOOL, NeedsYouCard, type CallView, type OwnerItem } from "@shared/ipc/approvals";
import type { SlotView } from "@shared/ipc/schedules";
import type { AgentRun } from "@shared/models";
import type { ApprovalAnswer, PendingApproval } from "../agents/runner";
import type { ItemSourceImpl } from "./engine";

/** Tool names that act outside the PC. Their approval says so on the page (PLAN rule 6). */
const OUTSIDE = /(^|_)(publish|post|send|submit|upload|reply|accept|apply|list|order)(_|$)/;

const asText = (v: unknown) => {
	try {
		return (typeof v === "string" ? v : JSON.stringify(v, null, 2)).slice(0, 4000);
	} catch {
		return String(v).slice(0, 4000);
	}
};

/** Schedule slots that ask (TASK-092). Yes runs the slot once; No skips it. No answer: the scheduler expires it. */
export function scheduleSource(s: { state(): { asking: SlotView[] }; run(id: string): unknown; skip(id: string): unknown }): ItemSourceImpl {
	return {
		name: "schedule",
		list: () =>
			s.state().asking.map((slot) => ({
				id: `schedule:${slot.id}`,
				kind: "approval" as const,
				source: "schedule" as const,
				ref: slot.id,
				title: `Run "${slot.scheduleName}" now?`,
				summary: slot.reason ?? "Its time came. It runs only after your yes.",
				createdAt: slot.slotAt,
				expiresAt: slot.expiresAt,
				outside: false,
				calls: [],
				card: null,
			})),
		answer: (item, action) => {
			if (action === "yes") s.run(item.ref);
			else s.skip(item.ref);
		},
	};
}

/** The Needs You card from an ask_owner call. Bad input still shows, as plain text. */
export function cardOf(input: unknown): NeedsYouCard {
	const p = NeedsYouCard.partial().safeParse(input);
	const v = p.success ? p.data : {};
	const list = (x: unknown) => (Array.isArray(x) ? x.map(String).slice(0, 20) : []);
	return {
		goal: String(v.goal ?? "The agent did not say."),
		done: list(v.done),
		links: list(v.links).filter((l) => /^https?:\/\//i.test(l)),
		screenshots: list(v.screenshots),
		why: String(v.why ?? "The agent did not say."),
		steps: list(v.steps),
	};
}

/**
 * The form for a request_credential call (TASK-114), built in main from the saved call. The asker is the run's
 * agent, never the agent's own text. A request that breaks the rules shows its problems; the owner can only decline.
 */
export function formOf(p: PendingApproval, asker: string): CredentialForm {
	const r = CredentialRequestBase.safeParse(p.input);
	if (!r.success) return { requestId: p.approvalId, service: "unknown", why: asText(p.input).slice(0, 500), asker, fields: [], warnings: [], problems: ["The request is not valid. Decline it."] };
	const req = r.data;
	return {
		requestId: p.approvalId,
		service: req.service,
		why: req.why,
		asker,
		fields: req.fields.map((f) => ({ ...f, secret: KIND_RULES[f.kind].secret, hint: KIND_RULES[f.kind].hint })),
		warnings: requestWarnings(req),
		problems: requestProblems(req),
	};
}

/**
 * Agent runs that wait for the owner (status needs_approval, saved in agent_runs). One item per run: a resume
 * needs an answer for every waiting call. A run with an ask_owner call is a Needs You item.
 */
export function agentSource(deps: {
	waiting(): AgentRun[];
	resume(id: string, answers: ApprovalAnswer[]): Promise<void>;
	cancel(id: string): void;
	/** The handle the owner's form made for a waiting request_credential call (TASK-114). */
	credentialFor?(requestId: string): string | null;
}): ItemSourceImpl {
	const pendingOf = (r: AgentRun) => (Array.isArray(r.pending) ? (r.pending as unknown as PendingApproval[]) : []);
	return {
		name: "agent",
		list: () =>
			deps
				.waiting()
				.filter((r) => pendingOf(r).length > 0)
				.map((r) => {
					const pending = pendingOf(r);
					const ask = pending.find((p) => p.tool === ASK_OWNER_TOOL);
					const cred = pending.find((p) => p.tool === REQUEST_CREDENTIAL_TOOL);
					const form = cred ? formOf(cred, r.agent) : undefined;
					const calls: CallView[] = pending.filter((p) => p !== ask && p !== cred).map((p) => ({ tool: p.tool, input: asText(p.input), reason: p.reason ?? null }));
					const card = ask
						? cardOf(ask.input)
						: form
							? {
									goal: `Give ${r.agent} access to ${form.service}`,
									done: [],
									links: [],
									screenshots: [],
									why: form.why,
									steps: ["Fill in the form and press Save and continue. Rozi seals what you type; the agent gets only a handle.", "Or press Cannot do to say no."],
								}
							: null;
					const tools = [...new Set(calls.map((c) => c.tool))].join(", ");
					return {
						id: `agent:${r.id}`,
						kind: ask || form ? ("needs_you" as const) : ("approval" as const),
						source: "agent" as const,
						ref: r.id,
						title: ask ? `${r.agent} needs you: ${card!.goal}` : form ? `${r.agent} asks for ${form.service} access` : `${r.agent} wants to use ${tools}`,
						// r.error: a run cut off right after a yes asks again, and says the step may have started (TASK-101).
						summary: [r.error, card ? card.why : (calls.find((c) => c.reason)?.reason ?? "It waits for your yes before this step.")].filter(Boolean).join(" "),
						createdAt: r.checkpointAt ?? r.updatedAt,
						expiresAt: null,
						outside: calls.some((c) => OUTSIDE.test(c.tool)),
						calls,
						card,
						...(form ? { form } : {}),
					};
				}),
		answer: async (item, action, note) => {
			if (action === "cancel") {
				deps.cancel(item.ref);
				return;
			}
			const run = deps.waiting().find((r) => r.id === item.ref);
			if (!run) throw new Error("This run no longer waits.");
			const answers: ApprovalAnswer[] = pendingOf(run).map((p) => {
				if (p.tool === REQUEST_CREDENTIAL_TOOL) {
					if (action === "done") {
						// Only the form saves values. The handle, not a value, goes back to the agent.
						const handle = deps.credentialFor?.(p.approvalId) ?? null;
						if (!handle) throw new Error("Fill in the form first, or press Cannot do.");
						return { approvalId: p.approvalId, approved: true, reason: handle };
					}
					return { approvalId: p.approvalId, approved: false, reason: `The owner said no to this access${note ? `: ${note}` : "."} Do not ask for it again in this run. Find a way that needs no credential, or stop and say why.` };
				}
				if (p.tool === ASK_OWNER_TOOL) {
					if (action === "done") return { approvalId: p.approvalId, approved: true, reason: note ?? undefined };
					return { approvalId: p.approvalId, approved: false, reason: `The owner cannot do this step${note ? `: ${note}` : "."} Do not ask for the same step again. Find another way that needs no owner step, or stop and say why.` };
				}
				if (action === "yes") return { approvalId: p.approvalId, approved: true };
				if (action === "done") return { approvalId: p.approvalId, approved: false, reason: "Ask for this call again after the owner's step, if you still need it." };
				return { approvalId: p.approvalId, approved: false, reason: `The owner said no${note ? `: ${note}` : "."} Do not try it again in this run.` };
			});
			await deps.resume(item.ref, answers);
		},
	};
}

/** Queue entries that wait for the owner's OK to use a paid key for one run (TASK-062). In memory, like the queue. */
export function paidKeySource(getQueue: () => { list(): { id: string; agent: string; state: string; message: string | null; paidProvider: string | null; addedAt: string }[]; consent(id: string, yes: boolean): void } | null): ItemSourceImpl {
	return {
		name: "paid-key",
		list: () =>
			(getQueue()?.list() ?? [])
				.filter((e) => e.state === "needs_consent")
				.map((e) => ({
					id: `paid-key:${e.id}`,
					kind: "approval" as const,
					source: "paid-key" as const,
					ref: e.id,
					title: `Use the paid key "${e.paidProvider ?? "?"}" for one ${e.agent} run?`,
					summary: e.message ?? "The free provider is at its limit. The paid key costs money.",
					createdAt: e.addedAt,
					expiresAt: null,
					outside: false,
					calls: [],
					card: null,
				})),
		answer: (item, action) => {
			const q = getQueue();
			if (!q) throw new Error("The run queue is not running.");
			q.consent(item.ref, action === "yes");
		},
	};
}

/**
 * Runs that were cut off: a power cut, a crash, a forced close, or lost internet (TASK-101). Every step is
 * saved, but nothing goes on by itself: the owner says yes (go on from the last saved step) or no (the run ends).
 */
export function resumeSource(deps: {
	interrupted(): AgentRun[];
	/** A note when going on costs money or cannot start now. Null: free. */
	costNote(run: AgentRun): string | null;
	online(): boolean;
	resume(id: string): Promise<void>;
	cancel(id: string, why: string): void;
}): ItemSourceImpl {
	return {
		name: "resume",
		list: () =>
			deps.interrupted().map((r) => {
				const title = typeof (r.task as { title?: unknown })?.title === "string" ? (r.task as { title: string }).title : `${r.agent} task`;
				const from =
					r.runner === "subscription"
						? "The Claude subscription keeps no progress: Yes starts this task again from the start."
						: r.steps > 0
							? `Yes: it goes on after step ${r.steps}. Finished steps are not done again.`
							: "Yes: it starts again; no step was finished.";
				const cost = deps.costNote(r);
				return {
					id: `resume:${r.id}`,
					kind: "approval" as const,
					source: "resume" as const,
					ref: r.id,
					title: `Go on with the ${r.agent} run "${title}"?`,
					summary: [r.error ?? "The run was cut off.", from, cost, "No: the run ends."].filter(Boolean).join(" "),
					createdAt: r.updatedAt,
					expiresAt: null,
					outside: false,
					calls: [],
					card: null,
				};
			}),
		answer: async (item, action) => {
			if (action === "no") {
				deps.cancel(item.ref, "The owner chose not to go on after the stop.");
				return;
			}
			if (!deps.online()) throw new Error("Rozi has no internet now. Answer again when the internet is back.");
			await deps.resume(item.ref);
		},
	};
}

export type { OwnerItem };

/**
 * A "test-needed" earning way the owner chose to test with a real account (TASK-107). A Needs You task:
 * Done = a real payout reached the owner (the way becomes "reported"), Cannot do = the test failed (blocked),
 * Cancel = the task closes and nothing changes.
 */
export function wayTestSource(deps: {
	tasks(): { id: string; name: string; country: string; reason: string; humanSteps: string[]; requestedAt: string }[];
	answer(id: string, country: string, outcome: "worked" | "failed" | "cancel", note: string | null): void;
	finished(ref: string, outcome: "done" | "failed" | "stopped", detail: string): void;
}): ItemSourceImpl {
	return {
		name: "way-test",
		list: () =>
			deps.tasks().map((t) => ({
				id: `way-test:${t.id}:${t.country}`,
				kind: "needs_you" as const,
				source: "way-test" as const,
				ref: `${t.id}:${t.country}`,
				title: `Test ${t.name} with a real account`,
				summary: t.reason,
				createdAt: t.requestedAt,
				expiresAt: null,
				outside: false,
				calls: [],
				card: {
					goal: `Find out if ${t.name} really pays you in ${t.country}.`,
					done: [],
					links: [],
					screenshots: [],
					why: `${t.reason} Rozi turns a way on only when its payout is known to work. Rozi cannot open an account or get paid for you.`,
					steps: [
						...t.humanSteps,
						"Open an account with your real name and finish its checks.",
						"Get one real payout to your own account.",
						"\"Done: it paid me\" when the payout reached you. \"It did not work\" when it failed or the site refused you. Write what happened in the note.",
					],
				},
			})),
		answer: (item, action, note) => {
			const [id = "", country = ""] = item.ref.split(":");
			const outcome = action === "done" ? "worked" : action === "cannot" ? "failed" : action === "cancel" ? "cancel" : null;
			if (!outcome) throw new Error(`"${action}" is not an answer for a way test.`);
			deps.answer(id, country, outcome, note);
			deps.finished(item.ref, outcome === "worked" ? "done" : outcome === "failed" ? "failed" : "stopped", outcome === "worked" ? "The way is now reported for your country. You can turn it on." : outcome === "failed" ? "The way is now blocked for your country." : "The test task was closed. Nothing changed.");
		},
	};
}

/** A browser hand-off (TASK-124) as the approval engine sees it. */
export interface HandoffItem {
	id: string;
	siteName: string;
	agent: string | null;
	kind: string;
	/** Plain words for the stop, like "a captcha (a check that you are a person)". */
	what: string;
	reason: string;
	url: string;
	createdAt: string;
}

/**
 * Browser hand-offs (TASK-123, TASK-124): code stopped an agent on a page only the owner may handle. The agent's
 * page action waits; the Chrome window is in front. Done: Rozi looks at the page again and the agent goes on.
 * Cannot do: the agent gets a no. Cancel: the run ends. A block is shown once, as a stop signal.
 */
export function browserSource(deps: { list(): HandoffItem[]; answer(id: string, action: "done" | "cannot" | "cancel", note: string | null): Promise<void> }): ItemSourceImpl {
	return {
		name: "browser",
		list: () =>
			deps.list().map((h) => {
				const block = h.kind === "blocked";
				return {
					id: `browser:${h.id}`,
					kind: "needs_you" as const,
					source: "browser" as const,
					ref: h.id,
					title: `${h.siteName} needs you: ${h.what}`,
					summary: block ? `${h.siteName} blocked Rozi. The agent stopped.` : `${h.agent ?? "An agent"} stopped at ${h.what} on ${h.siteName}.`,
					createdAt: h.createdAt,
					expiresAt: null,
					outside: false,
					calls: [],
					card: {
						goal: `${h.agent ?? "An agent"} was working on ${h.siteName}.`,
						done: [`Opened ${h.url}`],
						links: [],
						screenshots: [],
						why: `${block ? "The site blocked Rozi. A block is a stop signal: agents do not use this site until you press Check on the Credentials page, Websites." : `Code stops agents at ${h.what}. Only you do this step.`} ${h.reason}`,
						steps: block
							? ["Look at the site yourself in your own browser.", "If all is well, press Check for the site on the Credentials page (Websites).", "Press Done, continue to close this card."]
							: [`The ${h.siteName} window is in front now. Do the step there yourself.`, "Then press Done, continue. Rozi looks at the page again, and the agent goes on from there.", "If you cannot do it, press Cannot do and write why. Cancel stops the agent's task."],
					},
				};
			}),
		answer: async (item, action, note) => {
			if (action !== "done" && action !== "cannot" && action !== "cancel") throw new Error(`"${action}" is not an answer for this card.`);
			await deps.answer(item.ref, action, note);
		},
	};
}

/** A store draft that waits for the owner's go-live answer (TASK-143). What the owner sees is what is checked. */
export interface PublishItem {
	id: string;
	name: string;
	priceCents: number;
	fileName: string;
	fileSize: number;
	storeUrl: string | null;
	pushedAt: string;
}

/**
 * Going live on a store (TASK-143). Yes: the Publisher reads the product again, compares it with what is shown here,
 * and only then publishes. No: the store draft stays unpublished.
 */
export function publishSource(deps: { list(): PublishItem[]; goLive(id: string): Promise<void>; decline(id: string): void; finished(ref: string, outcome: "done" | "failed", detail: string): void }): ItemSourceImpl {
	return {
		name: "publish",
		list: () =>
			deps.list().map((l) => {
				const price = `$${(l.priceCents / 100).toFixed(2)}`;
				return {
					id: `publish:${l.id}`,
					kind: "approval" as const,
					source: "publish" as const,
					ref: l.id,
					title: `Go live on Gumroad: "${l.name}"?`,
					summary: `Rozi made an unpublished Gumroad draft: ${price}, file ${l.fileName}. Yes publishes it, so buyers can pay. No keeps it unpublished.`,
					createdAt: l.pushedAt,
					expiresAt: null,
					outside: true,
					calls: [{ tool: "gumroad publish", input: `Name: ${l.name}\nPrice: ${price}\nFile: ${l.fileName} (${Math.ceil(l.fileSize / 1024)} KB)\nDraft: ${l.storeUrl ?? "in your Gumroad products"}`, reason: "Rozi checks that the draft on Gumroad still matches this before it publishes." }],
					card: null,
				};
			}),
		answer: async (item, action) => {
			if (action === "no") return deps.decline(item.ref);
			if (action !== "yes") throw new Error(`"${action}" is not an answer for going live.`);
			await deps.goLive(item.ref);
			deps.finished(item.ref, "done", "It is live on Gumroad.");
		},
	};
}

/** A free item that waits for the owner to share it (TASK-148). */
export interface ShareItem {
	id: string;
	listingId: string;
	listingName: string;
	title: string;
	statusText: string;
	productLine: string;
	createdAt: string;
}

/**
 * Free distribution (TASK-148). Rozi has no send code: the owner reads the free item and shares it by hand, once.
 * Done: shared. Cannot do: it did not work out. Cancel: closed for good.
 */
export function shareSource(deps: { list(): ShareItem[]; answer(id: string, status: "shared" | "cannot" | "cancelled", note: string | null): void; finished(ref: string, outcome: "done" | "failed" | "stopped", detail: string): void }): ItemSourceImpl {
	return {
		name: "share",
		list: () =>
			deps.list().map((f) => ({
				id: `share:${f.id}`,
				kind: "needs_you" as const,
				source: "share" as const,
				ref: f.id,
				title: `Share the free item "${f.title}"`,
				summary: `A free picture with useful tips for "${f.listingName}". Read it first, then share it yourself.`,
				createdAt: f.createdAt,
				expiresAt: null,
				outside: false,
				calls: [],
				card: {
					goal: `People who need "${f.listingName}" see one useful free thing from you.`,
					done: [`Wrote the free item and drew its picture. Bottom line: ${f.productLine}`],
					links: [],
					screenshots: [],
					why: "A store listing alone gets no buyers. Rozi never posts or sends messages for you. No spam: share it once, only where people would want it.",
					steps: [
						"Open Ideas, find the listing, and read the free item and its picture. Fix or skip it if anything is wrong.",
						`Post the picture on your WhatsApp Status once, with this text: ${f.statusText}`,
						"Send the contact message only to people you know who would want this. Do not send it to everyone.",
						"Post it once in a group only if the group's rules allow it.",
						"Press Done when you shared it. Cannot do if it did not work out. Cancel to close it for good.",
					],
				},
			})),
		answer: (item, action, note) => {
			const status = action === "done" ? "shared" : action === "cannot" ? "cannot" : action === "cancel" ? "cancelled" : null;
			if (!status) throw new Error(`"${action}" is not an answer for sharing.`);
			deps.answer(item.ref, status, note);
			if (status !== "cancelled") deps.finished(item.ref, status === "shared" ? "done" : "failed", status === "shared" ? "Marked as shared by you." : "Marked as not shared.");
		},
	};
}

/**
 * Sell My App questions (TASK-182). One Needs You card per app while the last Re-check has owner questions. The owner
 * answers them on the Sell My App page; the card goes when none is left. Cancel hides it until the questions change.
 */
export function sellSource(deps: {
	list(): { appId: string; name: string; questions: string[]; hash: string; checkedAt: string }[];
	dismiss(appId: string, hash: string): void;
	finished(ref: string, outcome: "done" | "failed" | "stopped", detail: string): void;
}): ItemSourceImpl {
	return {
		name: "sell",
		list: () =>
			deps.list().map((q) => ({
				id: `sell:${q.appId}`,
				kind: "needs_you" as const,
				source: "sell" as const,
				ref: q.appId,
				title: `Answer ${q.questions.length} question${q.questions.length > 1 ? "s" : ""} for "${q.name}"`,
				summary: "Sell My App needs your answers. Only you can answer these; code cannot check them.",
				createdAt: q.checkedAt,
				expiresAt: null,
				outside: false,
				calls: [],
				card: {
					goal: `"${q.name}" can reach Ready to sell.`,
					done: ["Rozi read the app folder (read only) and checked every part it can check."],
					links: [],
					screenshots: [],
					why: "These parts are about your rights, your tests and your rules. Rozi cannot see them in the files.",
					steps: [...q.questions.map((x) => `Answer on the Sell My App page: ${x}`), "This card goes by itself when you answered them all. Cancel hides it until the questions change."],
				},
			})),
		answer: (item, action) => {
			const q = deps.list().find((x) => x.appId === item.ref);
			if (action === "done") {
				if (q) throw new Error(`${q.questions.length} question(s) still wait. Answer them on the Sell My App page; this card then goes by itself.`);
				deps.finished(item.ref, "done", "All questions answered.");
				return;
			}
			if (action === "cancel" || action === "cannot") {
				if (q) deps.dismiss(item.ref, q.hash);
				if (action === "cannot") deps.finished(item.ref, "failed", "Marked as not answered.");
				return;
			}
			throw new Error(`"${action}" is not an answer for Sell My App questions.`);
		},
	};
}

/** An email the Support agent sent to the owner (TASK-154). The title is fixed text: the subject is untrusted. */
export function mailSource(deps: {
	list(): { id: string; from: string; mailSubject: string; category: string; reasons: string[]; attack: boolean; createdAt: string }[];
	answer(replyId: string, state: "handled" | "dismissed"): void;
	finished(ref: string, outcome: "done" | "failed" | "stopped", detail: string): void;
}): ItemSourceImpl {
	return {
		name: "mail",
		list: () =>
			deps.list().map((r) => ({
				id: `mail:${r.id}`,
				kind: "needs_you" as const,
				source: "mail" as const,
				ref: r.id,
				title: "An email needs your answer",
				// Fixed words and the category name only: the reasons may be model text, and the subject is mail text.
				summary: `Rozi made no draft for this email (${r.category}). Open it to see why.`,
				createdAt: r.createdAt,
				expiresAt: null,
				outside: false,
				calls: [],
				card: {
					goal: `Answer the email from ${r.from} yourself. Subject: ${r.mailSubject || "(none)"}`,
					done: [],
					links: [],
					screenshots: [],
					why: `${r.attack ? "The email tried to give the AI orders. " : ""}Rozi does not draft a reply for this kind of email. ${r.reasons.join(" ")}`,
					steps: ["Read the email on the Email Inbox page.", "Answer it yourself in Gmail, or decide that it needs no answer.", '"Done" when it is handled. "Cancel" to close this item without an answer.'],
				},
			})),
		answer: (item, action) => {
			if (action !== "done" && action !== "cancel") throw new Error(`"${action}" is not an answer for an email.`);
			deps.answer(item.ref, action === "done" ? "handled" : "dismissed");
			deps.finished(item.ref, action === "done" ? "done" : "stopped", action === "done" ? "Marked as handled." : "Closed without an answer.");
		},
	};
}
