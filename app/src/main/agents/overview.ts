import type { AgentRow, AgentsOverview, KeyCap, LimitView, LiveRun } from "@shared/ipc/agents";
import type { AgentRun } from "@shared/models";
import type { Db } from "../db/connection";
import { dayRange } from "../dashboard/dashboard";
import type { BudgetStatus } from "./budget";
import { AGENT_SKILLS } from "./skills";

/** The agents of PLAN section 4. `notBuilt`: the phase that adds the agent; null when it runs today. */
export const AGENTS: readonly { name: string; label: string; job: string; notBuilt: string | null }[] = [
	{ name: "market-finder", label: "Market Finder", job: "Finds new earning ways with evidence and payout proof.", notBuilt: null },
	{ name: "demand-scout", label: "Demand Scout", job: "Finds what people want and ask for.", notBuilt: null },
	{ name: "idea-judge", label: "Idea Judge", job: "Scores ideas against evidence.", notBuilt: null },
	{ name: "proposal-writer", label: "Proposal writer", job: "Drafts a proposal for a pasted job from your own facts. You send it. No tools.", notBuilt: null },
	{ name: "job-reader", label: "Job reader", job: "Reads a job post you pasted and checks it against the gate. No tools.", notBuilt: null },
	{ name: "policy-checker", label: "Policy Checker", job: "Checks site terms and country payout.", notBuilt: null },
	{ name: "planner", label: "Planner", job: "Writes a plan for each approved idea.", notBuilt: null },
	{ name: "builder", label: "Builder", job: "Writes small templates as files, or a build brief for a bigger app. No tools; Rozi never runs its files.", notBuilt: null },
	{ name: "creator", label: "Creator", job: "Writes store listings from an approved plan. One call, checked by code.", notBuilt: null },
	{ name: "publisher", label: "Publisher", job: "Makes unpublished Gumroad drafts by API (plain code, no AI). Goes live only after your yes.", notBuilt: null },
	{ name: "support", label: "Support", job: "Reads customer email and drafts replies. No tools.", notBuilt: "Phase 9" },
	{ name: "verifier", label: "Verifier", job: "Tests the work, with no shared context with the maker.", notBuilt: null },
	{ name: "accountant", label: "Accountant", job: "Records real earnings: Gumroad sales by API, other platforms from pages you paste, each row checked by code.", notBuilt: null },
	{ name: "app-inspector", label: "App Inspector", job: "Reads the file tree, manifests and docs of an app folder you pick (read only, secrets removed) and describes the app for a sale check.", notBuilt: null },
];

type Usage = { agent: string; tokens: number; usd: number; unpriced: number; calls: number };

export function agentsOverview(
	d: Db,
	o: {
		day: string;
		budget: BudgetStatus;
		keys: KeyCap[];
		limits: LimitView[];
		/** Runs with a live worker now. */
		live: AgentRun[];
		queued: number;
	},
): AgentsOverview {
	const { from, to } = dayRange(o.day);
	const usage = d
		.prepare(
			`SELECT purpose AS p, count(*) AS calls, coalesce(sum(input_tokens + output_tokens), 0) AS tokens,
				coalesce(sum(CASE WHEN billing = 'api' THEN cost_usd END), 0) AS usd,
				coalesce(sum(billing = 'unknown' OR (billing = 'api' AND cost_usd IS NULL)), 0) AS unpriced
			FROM ai_usage WHERE created_at >= ? AND created_at < ? GROUP BY purpose`,
		)
		.all(from, to) as { p: string; calls: number; tokens: number; usd: number; unpriced: number }[];
	const byAgent = new Map<string, Usage>();
	const other = { calls: 0, tokens: 0, usdToday: 0, unpricedToday: 0 };
	for (const u of usage) {
		if (u.p.startsWith("agent.")) {
			const agent = u.p.slice(6);
			const a = byAgent.get(agent) ?? { agent, tokens: 0, usd: 0, unpriced: 0, calls: 0 };
			a.tokens += u.tokens;
			a.usd += u.usd;
			a.unpriced += u.unpriced;
			a.calls += u.calls;
			byAgent.set(agent, a);
		} else {
			other.calls += u.calls;
			other.tokens += u.tokens;
			other.usdToday += u.usd;
			other.unpricedToday += u.unpriced;
		}
	}
	const runs = d
		.prepare(
			`SELECT agent, sum(created_at >= ? AND created_at < ?) AS today, sum(status IN ('needs_approval', 'interrupted')) AS waiting, max(created_at) AS last
			FROM agent_runs GROUP BY agent`,
		)
		.all(from, to) as { agent: string; today: number; waiting: number; last: string | null }[];
	const runsOf = new Map(runs.map((r) => [r.agent, r]));
	const working = new Map<string, number>();
	for (const r of o.live) working.set(r.agent, (working.get(r.agent) ?? 0) + 1);

	const row = (name: string, label: string, job: string, notBuilt: string | null): AgentRow => {
		const u = byAgent.get(name);
		const r = runsOf.get(name);
		return {
			name,
			label,
			job,
			notBuilt,
			skills: AGENT_SKILLS[name]?.length ?? 0,
			runsToday: r?.today ?? 0,
			tokensToday: u?.tokens ?? 0,
			usdToday: u?.usd ?? 0,
			unpricedToday: u?.unpriced ?? 0,
			working: working.get(name) ?? 0,
			waiting: r?.waiting ?? 0,
			lastRunAt: r?.last ?? null,
		};
	};
	const known = new Set(AGENTS.map((a) => a.name));
	const extra = [...new Set([...byAgent.keys(), ...runsOf.keys()])].filter((n) => !known.has(n)).sort();
	const agents = [...AGENTS.map((a) => row(a.name, a.label, a.job, a.notBuilt)), ...extra.map((n) => row(n, n, "Not one of the planned agents (a test or a check).", null))];

	const live: LiveRun[] = o.live.map((r) => {
		const t = (r.task ?? {}) as { title?: string; runTokens?: number };
		return { id: r.id, agent: r.agent, title: t.title ?? `${r.agent} task`, steps: r.steps, usedTokens: r.usedTokens, tokenLimit: Math.min(t.runTokens ?? o.budget.runLimit, o.budget.runLimit), since: r.createdAt };
	});

	return { day: o.day, budget: o.budget, agents, other, keys: o.keys, limits: o.limits, live, queued: o.queued };
}
