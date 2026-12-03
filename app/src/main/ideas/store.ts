import { randomUUID } from "node:crypto";
import type { IdeaEvidence, IdeaResult, JudgeOut } from "@shared/ideas/judge";
import { JudgeOut as JudgeOutSchema } from "@shared/ideas/judge";
import { JobFacts, type JobGate, type JobSite } from "@shared/ideas/jobs";
import { PlanOut, proposePath, type BuildPath } from "@shared/ideas/plan";
import type { IdeaView, JobLeadView, PlanView, ProposalView } from "@shared/ipc/ideas";
import type { ProposalOut } from "@shared/ideas/proposal";
import type { Db } from "../db/connection";

/**
 * Ideas, plans, build requests and job leads (TASK-134 to 137, migration 20). Status changes come only from the
 * owner's IPC calls. The database refuses a plan for an idea that is not approved, a plan edit that keeps its
 * approval, and a build row without both approvals for that plan version.
 */

type Row = Record<string, unknown>;
export class IdeaError extends Error {}

export type Rescore = (o: { judge: JudgeOut; evidence: IdeaEvidence[]; wayId: string | null; wayConfirmed: boolean; plan: PlanOut | null }) => IdeaResult;

export function createIdeas(deps: { getDb: () => Db; now?: () => Date; onChange?: () => void; rescore: Rescore }) {
	const now = () => (deps.now?.() ?? new Date()).toISOString();
	const d = () => deps.getDb();
	const changed = () => deps.onChange?.();

	const evidenceOf = (ideaId: string): IdeaEvidence[] =>
		(
			d()
				.prepare(
					`SELECT e.id, e.quote, e.created_at, s.id AS source_id, s.kind, s.url, s.title, s.author_hash, s.published_at, s.captured_at, s.warnings
					 FROM idea_evidence ie JOIN evidence e ON e.id = ie.evidence_id JOIN evidence_sources s ON s.id = e.source_id
					 WHERE ie.idea_id = ? ORDER BY e.created_at`,
				)
				.all(ideaId) as Row[]
		).map((r) => ({
			id: String(r.id),
			kind: String(r.kind),
			authorHash: (r.author_hash as string | null) ?? null,
			sourceId: String(r.source_id),
			url: (r.url as string | null) ?? null,
			quote: String(r.quote),
			date: (r.published_at as string | null) ?? String(r.captured_at),
			blocked: (JSON.parse(String(r.warnings)) as string[]).some((w) => w.startsWith("Blocked")),
			title: (r.title as string | null) ?? null,
		}));

	const planRow = (ideaId: string) => d().prepare("SELECT * FROM plans WHERE idea_id = ? ORDER BY created_at DESC LIMIT 1").get(ideaId) as Row | undefined;

	const toView = (r: Row): IdeaView => {
		const id = String(r.id);
		const judge = JudgeOutSchema.parse(JSON.parse(String(r.judge)));
		const ev = evidenceOf(id);
		const wayId = (r.way_id as string | null) ?? null;
		const p = planRow(id);
		let plan: PlanView | null = null;
		if (p) {
			const body = PlanOut.parse(JSON.parse(String(p.body)));
			plan = {
				id: String(p.id),
				version: Number(p.version),
				body,
				path: p.path as BuildPath,
				proposedPath: p.proposed_path as BuildPath,
				status: p.status as PlanView["status"],
				decidedAt: (p.decided_at as string | null) ?? null,
				plannedBy: String(p.planned_by),
				updatedAt: String(p.updated_at),
				gate: deps.rescore({ judge, evidence: ev, wayId, wayConfirmed: r.way_confirmed === 1, plan: body }),
			};
		}
		const b = d().prepare("SELECT * FROM builds WHERE idea_id = ? ORDER BY requested_at DESC LIMIT 1").get(id) as Row | undefined;
		const way = wayId ? (d().prepare("SELECT name FROM ways WHERE id = ?").get(wayId) as Row | undefined) : undefined;
		return {
			id,
			title: String(r.title),
			summary: String(r.summary),
			origin: r.origin as IdeaView["origin"],
			demandItemId: (r.demand_item_id as string | null) ?? null,
			wayId,
			wayName: way ? String(way.name) : null,
			wayConfirmed: r.way_confirmed === 1,
			agentCan: String(r.agent_can),
			ownerDoes: String(r.owner_does),
			score: Number(r.score),
			passed: r.passed === 1,
			result: JSON.parse(String(r.result)) as IdeaResult,
			status: r.status as IdeaView["status"],
			decidedAt: (r.decided_at as string | null) ?? null,
			decidedNote: (r.decided_note as string | null) ?? null,
			approvedFailing: r.approved_failing === 1,
			judgedBy: String(r.judged_by),
			createdAt: String(r.created_at),
			evidence: ev.map((e) => ({ id: e.id, kind: e.kind as IdeaView["evidence"][number]["kind"], quote: e.quote, url: e.url, title: (e as IdeaEvidence & { title: string | null }).title, date: e.date, blocked: e.blocked })),
			plan,
			build: b ? { id: String(b.id), path: b.path as BuildPath, planVersion: Number(b.plan_version), state: String(b.state), requestedAt: String(b.requested_at) } : null,
		};
	};

	const proposalOf = (leadId: string): ProposalView | null => {
		const p = d().prepare("SELECT * FROM proposals WHERE lead_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(leadId) as Row | undefined;
		return p
			? { id: String(p.id), text: String(p.text), claims: JSON.parse(String(p.claims)), gaps: JSON.parse(String(p.gaps)), status: p.status as ProposalView["status"], draftedBy: String(p.drafted_by), createdAt: String(p.created_at), sentAt: (p.sent_at as string | null) ?? null }
			: null;
	};

	const must = (id: string): Row => {
		const r = d().prepare("SELECT * FROM ideas WHERE id = ?").get(id) as Row | undefined;
		if (!r) throw new IdeaError("This idea is gone.");
		return r;
	};
	const view = (id: string) => toView(must(id));
	/** After a build request the plan is fixed: the build names that exact version. */
	const noBuild = (ideaId: string): void => {
		if (d().prepare("SELECT 1 FROM builds WHERE idea_id = ?").get(ideaId)) throw new IdeaError("A build was already asked for this plan. The plan cannot change now.");
	};
	/** Scores the idea again from its stored rows and today's way facts (the gate runs again at each decision). */
	const refresh = (id: string): void => {
		const r = must(id);
		const judge = JudgeOutSchema.parse(JSON.parse(String(r.judge)));
		const res = deps.rescore({ judge, evidence: evidenceOf(id), wayId: (r.way_id as string | null) ?? null, wayConfirmed: r.way_confirmed === 1, plan: null });
		d().prepare("UPDATE ideas SET result = ?, score = ?, passed = ? WHERE id = ?").run(JSON.stringify(res), res.score, res.passed ? 1 : 0, id);
	};

	return {
		/** Stores one judged idea with the evidence ids it rests on (all ids must exist). */
		add(o: { judge: JudgeOut; result: IdeaResult; evidenceIds: string[]; origin: "demand" | "owner"; demandItemId: string | null; wayId: string | null; judgedBy: string }): string {
			const id = randomUUID();
			const t = now();
			d().exec("BEGIN");
			try {
				d()
					.prepare(
						`INSERT INTO ideas (id, title, summary, origin, demand_item_id, way_id, agent_can, owner_does, judge, result, score, passed, judged_by, created_at, updated_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(id, o.judge.title, o.judge.summary, o.origin, o.demandItemId, o.wayId, o.judge.agentCan, o.judge.ownerDoes, JSON.stringify(o.judge), JSON.stringify(o.result), o.result.score, o.result.passed ? 1 : 0, o.judgedBy, t, t);
				const ins = d().prepare("INSERT OR IGNORE INTO idea_evidence (idea_id, evidence_id) VALUES (?, ?)");
				for (const e of o.evidenceIds) ins.run(id, e);
				d().exec("COMMIT");
			} catch (err) {
				d().exec("ROLLBACK");
				throw err;
			}
			refresh(id);
			changed();
			return id;
		},

		/** Demand items that already have an idea. */
		judgedItems: (): Set<string> => new Set((d().prepare("SELECT demand_item_id FROM ideas WHERE demand_item_id IS NOT NULL").all() as Row[]).map((r) => String(r.demand_item_id))),

		list: (limit = 100): IdeaView[] => (d().prepare("SELECT * FROM ideas ORDER BY (status = 'new') DESC, score DESC, created_at DESC LIMIT ?").all(limit) as Row[]).map(toView),
		view,

		/** The owner says the Judge's way pick fits (its payout facts then count), or drops it. */
		confirmWay(id: string, fits: boolean): IdeaView {
			const v = view(id);
			if (!v.wayId) throw new IdeaError("The Judge picked no way for this idea.");
			if (v.build) throw new IdeaError("A build was already asked for.");
			if (fits) d().prepare("UPDATE ideas SET way_confirmed = 1, updated_at = ? WHERE id = ?").run(now(), id);
			else d().prepare("UPDATE ideas SET way_id = NULL, way_confirmed = 0, updated_at = ? WHERE id = ?").run(now(), id);
			refresh(id);
			changed();
			return view(id);
		},

		/** The owner's yes or no. A yes on an idea that failed a gate needs `confirm` (ask first). */
		decide(id: string, yes: boolean, note: string | null, confirm: boolean): IdeaView {
			refresh(id);
			const v = view(id);
			if (yes && !v.passed && !confirm) throw new IdeaError(`This idea failed ${v.result.failed.length} gate check(s). Look at them, then approve again to confirm.`);
			if (!yes && v.build) throw new IdeaError("A build was already asked for. It cannot be denied now.");
			d()
				.prepare("UPDATE ideas SET status = ?, decided_at = ?, decided_note = ?, approved_failing = ?, updated_at = ? WHERE id = ?")
				.run(yes ? "approved" : "denied", now(), note, yes && !v.passed ? 1 : 0, now(), id);
			// A plan cannot stay approved under an idea that is not.
			if (!yes) d().prepare("UPDATE plans SET status = 'denied', decided_at = ?, updated_at = ? WHERE idea_id = ? AND status = 'approved'").run(now(), now(), id);
			changed();
			return view(id);
		},

		/** Stores the Planner's plan as a draft (the database refuses it if the idea is not approved). */
		addPlan(ideaId: string, body: PlanOut, by: string): IdeaView {
			noBuild(ideaId);
			const t = now();
			const path = proposePath(body);
			const old = planRow(ideaId);
			if (old) {
				// A new plan is a new version of the same row; its approval is cleared.
				d()
					.prepare("UPDATE plans SET body = ?, path = ?, proposed_path = ?, version = version + 1, status = 'draft', decided_at = NULL, planned_by = ?, updated_at = ? WHERE id = ?")
					.run(JSON.stringify(body), path, path, by, t, String(old.id));
			} else {
				d()
					.prepare("INSERT INTO plans (id, idea_id, body, path, proposed_path, planned_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
					.run(randomUUID(), ideaId, JSON.stringify(body), path, path, by, t, t);
			}
			changed();
			return view(ideaId);
		},

		/** The owner changes the build path: a new plan version that needs a new approval. */
		setPath(ideaId: string, path: BuildPath): IdeaView {
			noBuild(ideaId);
			const p = planRow(ideaId);
			if (!p) throw new IdeaError("This idea has no plan yet.");
			if (p.path === path) return view(ideaId);
			d().prepare("UPDATE plans SET path = ?, version = version + 1, status = 'draft', decided_at = NULL, updated_at = ? WHERE id = ?").run(path, now(), String(p.id));
			changed();
			return view(ideaId);
		},

		/** The second approval. A plan whose gate fails needs `confirm`. */
		decidePlan(ideaId: string, yes: boolean, confirm: boolean): IdeaView {
			noBuild(ideaId);
			const v = view(ideaId);
			if (!v.plan) throw new IdeaError("This idea has no plan yet.");
			if (yes && !v.plan.gate.passed && !confirm) throw new IdeaError(`With this plan the idea fails ${v.plan.gate.failed.length} gate check(s). Look at them, then approve again to confirm.`);
			d().prepare("UPDATE plans SET status = ?, decided_at = ?, updated_at = ? WHERE id = ?").run(yes ? "approved" : "denied", now(), now(), v.plan.id);
			changed();
			return view(ideaId);
		},

		/** Asks for a build of the approved plan version. The Builder (Phase 8) picks it up; nothing runs today. */
		requestBuild(ideaId: string, confirm: boolean): IdeaView {
			const v = view(ideaId);
			if (!v.plan) throw new IdeaError("This idea has no plan yet.");
			if (v.build) throw new IdeaError("A build was already asked for.");
			// The gate runs again at build time (way facts can change); a fail needs the owner's confirm.
			if (!v.plan.gate.passed && !confirm) throw new IdeaError(`The gate fails now (${v.plan.gate.failed.length} check(s)). Look at them, then ask again to confirm.`);
			d()
				.prepare("INSERT INTO builds (id, idea_id, plan_id, plan_version, path, requested_at) VALUES (?, ?, ?, ?, ?, ?)")
				.run(randomUUID(), ideaId, v.plan.id, v.plan.version, v.plan.path, now());
			changed();
			return view(ideaId);
		},

		addJob(o: { site: JobSite; url: string | null; text: string; facts: JobFacts; gate: JobGate; readBy: string }): JobLeadView {
			const id = randomUUID();
			d()
				.prepare("INSERT INTO job_leads (id, site, url, text, facts, gate, passed, warnings, refusal, read_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
				.run(id, o.site, o.url, o.text, JSON.stringify(o.facts), JSON.stringify(o.gate), o.gate.passed ? 1 : 0, JSON.stringify(o.gate.warnings), o.gate.refusal, o.readBy, now());
			changed();
			return this.jobs().find((j) => j.id === id)!;
		},
		jobs: (limit = 100): JobLeadView[] =>
			(d().prepare("SELECT * FROM job_leads WHERE status = 'new' ORDER BY created_at DESC LIMIT ?").all(limit) as Row[]).map((r) => ({
				proposal: proposalOf(String(r.id)),
				id: String(r.id),
				site: r.site as JobSite,
				url: (r.url as string | null) ?? null,
				text: String(r.text),
				facts: JobFacts.parse(JSON.parse(String(r.facts))),
				gate: JSON.parse(String(r.gate)) as JobGate,
				passed: r.passed === 1,
				status: r.status as JobLeadView["status"],
				readBy: String(r.read_by),
				createdAt: String(r.created_at),
			})),
		judgeOf(id: string): JudgeOut {
			return JudgeOutSchema.parse(JSON.parse(String(must(id).judge)));
		},
		job(id: string): JobLeadView {
			const j = this.jobs(500).find((x) => x.id === id);
			if (!j) throw new IdeaError("This job lead is gone.");
			return j;
		},
		addProposal(leadId: string, p: ProposalOut, gaps: string[], by: string): JobLeadView {
			d()
				.prepare("INSERT INTO proposals (id, lead_id, text, claims, gaps, drafted_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
				.run(randomUUID(), leadId, p.text, JSON.stringify(p.claims), JSON.stringify(gaps), by, now());
			changed();
			return this.job(leadId);
		},
		/** The owner sent the newest draft by hand. Rozi has no send code. */
		markSent(leadId: string): JobLeadView {
			const p = proposalOf(leadId);
			if (!p) throw new IdeaError("Draft a proposal first.");
			if (p.status === "sent") return this.job(leadId);
			d().prepare("UPDATE proposals SET status = 'sent', sent_at = ? WHERE id = ?").run(now(), p.id);
			changed();
			return this.job(leadId);
		},
		dismissJob(id: string): void {
			d().prepare("UPDATE job_leads SET status = 'dismissed' WHERE id = ?").run(id);
			changed();
		},
	};
}
export type Ideas = ReturnType<typeof createIdeas>;
