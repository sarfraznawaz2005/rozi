import { z } from "zod";
import { SourceKind } from "../evidence/evidence";
import { IdeaResult } from "../ideas/judge";
import { JobFacts, JobGate, JobSite } from "../ideas/jobs";
import { BuildPath, PlanOut } from "../ideas/plan";
import { defineChannel, NoInput } from "./channels";

/**
 * Ideas page (TASK-134 to 136) and Job Leads (TASK-137). Only these owner channels change an idea's or a plan's
 * status; no agent tool can. Nothing builds without two approvals (the idea, then this plan version).
 */

export const IdeaEvidenceView = z.object({
	id: z.string(),
	kind: SourceKind,
	quote: z.string(),
	url: z.string().nullable(),
	title: z.string().nullable(),
	date: z.string().nullable(),
	blocked: z.boolean(),
});
export type IdeaEvidenceView = z.infer<typeof IdeaEvidenceView>;

export const PlanView = z.object({
	id: z.string(),
	version: z.number(),
	body: PlanOut,
	path: BuildPath,
	proposedPath: BuildPath,
	status: z.enum(["draft", "approved", "denied"]),
	decidedAt: z.string().nullable(),
	plannedBy: z.string(),
	updatedAt: z.string(),
	/** The quick gate again with the plan's hours and kill rule. */
	gate: IdeaResult,
});
export type PlanView = z.infer<typeof PlanView>;

export const IdeaView = z.object({
	id: z.string(),
	title: z.string(),
	summary: z.string(),
	origin: z.enum(["demand", "owner"]),
	demandItemId: z.string().nullable(),
	wayId: z.string().nullable(),
	wayName: z.string().nullable(),
	wayConfirmed: z.boolean(),
	agentCan: z.string(),
	ownerDoes: z.string(),
	score: z.number(),
	passed: z.boolean(),
	result: IdeaResult,
	status: z.enum(["new", "approved", "denied"]),
	decidedAt: z.string().nullable(),
	decidedNote: z.string().nullable(),
	approvedFailing: z.boolean(),
	judgedBy: z.string(),
	createdAt: z.string(),
	evidence: z.array(IdeaEvidenceView),
	plan: PlanView.nullable(),
	build: z.object({ id: z.string(), path: BuildPath, planVersion: z.number(), state: z.string(), requestedAt: z.string() }).nullable(),
});
export type IdeaView = z.infer<typeof IdeaView>;

export const ProposalView = z.object({
	id: z.string(),
	text: z.string(),
	claims: z.array(z.object({ sentence: z.string(), source: z.string() })),
	gaps: z.array(z.string()),
	status: z.enum(["draft", "sent"]),
	draftedBy: z.string(),
	createdAt: z.string(),
	sentAt: z.string().nullable(),
});
export type ProposalView = z.infer<typeof ProposalView>;

export const JobLeadView = z.object({
	id: z.string(),
	site: JobSite,
	url: z.string().nullable(),
	text: z.string(),
	facts: JobFacts,
	gate: JobGate,
	passed: z.boolean(),
	status: z.enum(["new", "dismissed"]),
	readBy: z.string(),
	createdAt: z.string(),
	/** The newest proposal draft, if any. */
	proposal: ProposalView.nullable(),
});
export type JobLeadView = z.infer<typeof JobLeadView>;

const Id = z.object({ id: z.string().min(1).max(60) });
/** `confirm`: the owner saw the failed gates and approves anyway (owner choice 2026-12-03: ask first). */
const Decide = Id.extend({ yes: z.boolean(), note: z.string().trim().max(500).nullable().default(null), confirm: z.boolean().default(false) });

export const ideasChannels = {
	list: defineChannel("ideas:list", NoInput, z.array(IdeaView)),
	decide: defineChannel("ideas:decide", Decide, IdeaView),
	/** The owner says the Judge's way pick fits, or drops it. */
	way: defineChannel("ideas:way", Id.extend({ fits: z.boolean() }), IdeaView),
	/** Judges demand items that have no idea yet (at most 3 per call). */
	judgeNow: defineChannel("ideas:judge:now", NoInput, z.object({ judged: z.number(), message: z.string() })),
	plan: defineChannel("ideas:plan", Id, IdeaView),
	planPath: defineChannel("ideas:plan:path", Id.extend({ path: BuildPath }), IdeaView),
	planDecide: defineChannel("ideas:plan:decide", Decide, IdeaView),
	build: defineChannel("ideas:build", Id.extend({ confirm: z.boolean().default(false) }), IdeaView),
	jobs: defineChannel("jobs:list", NoInput, z.array(JobLeadView)),
	jobAdd: defineChannel("jobs:add", z.object({ site: JobSite, url: z.string().trim().max(2000).nullable(), text: z.string().max(30_000) }), JobLeadView),
	jobDismiss: defineChannel("jobs:dismiss", Id, z.object({ ok: z.literal(true) })),
	/** The owner's own freelance facts: the only source for claims about the owner in a proposal. */
	factsGet: defineChannel("jobs:facts:get", NoInput, z.object({ facts: z.string() })),
	factsSet: defineChannel("jobs:facts:set", z.object({ facts: z.string().max(4000) }), z.object({ facts: z.string() })),
	/** Drafts a proposal for a lead. A lead that failed the gate needs `confirm` (ask first). Never sends. */
	draft: defineChannel("jobs:draft", Id.extend({ confirm: z.boolean().default(false) }), JobLeadView),
	/** The owner says they sent the proposal by hand. */
	sent: defineChannel("jobs:sent", Id, JobLeadView),
};

export const ideasEvents = { changed: "ideas:changed" } as const;
