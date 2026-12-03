import { randomUUID } from "node:crypto";
import type { ActivityEntry, ActivityFacets, ActivityKind, ActivityOutcome, ActivityQuery, DaySummary } from "@shared/ipc/activity";
import type { AgentRun } from "@shared/models";
import type { Db } from "../db/connection";
import { dayRange, localDay } from "../dashboard/dashboard";
import { redact } from "../security/redact";

/**
 * Activity Log (TASK-099). One row per action: what each agent, the scheduler, the owner and Rozi did, with
 * the earning way and the platform it was for. The table is append only (migration 13 triggers).
 *
 * What is never written here: prompts, model answers of customer runs, and tool input of customer runs. A tool
 * call keeps only its name and a short, redacted hint (the command, the file name).
 *
 * Writing never throws: a broken log must not stop a run.
 */

export interface ActivityInput {
	actor: string;
	kind: ActivityKind;
	summary: string;
	way?: string | null;
	platform?: string | null;
	runId?: string | null;
	ref?: string | null;
	outcome?: ActivityOutcome | null;
	/** Small facts for the daily summary and for the recorder (never secrets or customer text). */
	detail?: Record<string, unknown> | null;
	at?: string;
}

type Row = { id: string; at: string; actor: string; kind: ActivityKind; way: string | null; platform: string | null; run_id: string | null; ref: string | null; outcome: ActivityOutcome | null; summary: string };

const toEntry = (r: Row): ActivityEntry => ({ id: r.id, at: r.at, actor: r.actor, kind: r.kind, way: r.way, platform: r.platform, runId: r.run_id, ref: r.ref, outcome: r.outcome, summary: r.summary });
const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function createActivityLog(deps: { getDb: () => Db; now?: () => Date; onAdd?: (e: ActivityEntry) => void; log?: (text: string, err: unknown) => void }) {
	const now = () => deps.now?.() ?? new Date();

	return {
		/** Appends one entry. Returns it, or null when it could not be written. */
		add(e: ActivityInput): ActivityEntry | null {
			try {
				const at = e.at ?? now().toISOString();
				const row: Row = {
					id: randomUUID(),
					at,
					actor: short(e.actor, 60),
					kind: e.kind,
					way: e.way ?? null,
					platform: e.platform ?? null,
					run_id: e.runId ?? null,
					ref: e.ref ?? null,
					outcome: e.outcome ?? null,
					summary: short(redact(e.summary.replace(/\s+/g, " ").trim()), 400),
				};
				deps
					.getDb()
					.prepare(`INSERT INTO activity (id, at, actor, kind, way, platform, run_id, ref, outcome, summary, detail, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
					.run(row.id, at, row.actor, row.kind, row.way, row.platform, row.run_id, row.ref, row.outcome, row.summary, e.detail ? JSON.stringify(e.detail) : null, at, at);
				const entry = toEntry(row);
				try {
					deps.onAdd?.(entry);
				} catch {
					// Telling the window must not undo the entry.
				}
				return entry;
			} catch (err) {
				deps.log?.("could not write an Activity Log entry", err);
				return null;
			}
		},

		/** Newest first. Filters: local day, actor, kind, way, platform. */
		list(q: ActivityQuery & { limit: number }): { entries: ActivityEntry[]; more: boolean } {
			const where: string[] = [];
			const args: string[] = [];
			if (q.day) {
				const { from, to } = dayRange(q.day);
				where.push("at >= ? AND at < ?");
				args.push(from, to);
			}
			for (const [col, v] of [
				["actor", q.actor],
				["kind", q.kind],
				["way", q.way],
				["platform", q.platform],
			] as const) {
				if (v) {
					where.push(`${col} = ?`);
					args.push(v);
				}
			}
			if (q.before) {
				where.push("at < ?");
				args.push(q.before);
			}
			const rows = deps
				.getDb()
				.prepare(`SELECT id, at, actor, kind, way, platform, run_id, ref, outcome, summary FROM activity ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY at DESC, rowid DESC LIMIT ?`)
				.all(...args, q.limit + 1) as Row[];
			return { entries: rows.slice(0, q.limit).map(toEntry), more: rows.length > q.limit };
		},

		/** The values the filters can take. */
		facets(): ActivityFacets {
			const d = deps.getDb();
			const col = (c: "actor" | "way" | "platform") => (d.prepare(`SELECT DISTINCT ${c} AS v FROM activity WHERE ${c} IS NOT NULL ORDER BY ${c}`).all() as { v: string }[]).map((r) => r.v);
			return { actors: col("actor"), ways: col("way"), platforms: col("platform") };
		},

		/** The last run entry of one run, for the recorder after a restart. */
		lastRunKey(runId: string): string | null {
			const r = deps.getDb().prepare(`SELECT json_extract(detail, '$.key') AS k FROM activity WHERE run_id = ? AND kind = 'run' ORDER BY at DESC, rowid DESC LIMIT 1`).get(runId) as { k: string | null } | undefined;
			return r?.k ?? null;
		},
	};
}

export type ActivityLog = ReturnType<typeof createActivityLog>;

/* ---------- agent runs ---------- */

type TaskFacts = { title?: string; way?: string; platform?: string; customer?: boolean };
const factsOf = (run: AgentRun): TaskFacts => (run.task && typeof run.task === "object" ? (run.task as TaskFacts) : {});

const STOPPED = new Set(["aborted"]);
const OK = new Set(["done"]);
const REASON: Record<string, string> = {
	max_steps: "it used all its steps",
	budget: "it reached its token limit",
	money_cap: "a paid key reached its daily money cap",
	rate_limited: "the AI provider is at its limit; it goes on when the limit ends",
	cut_off: "the answer was cut off",
	loop: "it repeated the same step",
	no_progress: "it made nothing for many steps",
	error: "it failed",
};

/** A short, safe hint of a tool call's input. Customer runs get none. */
export function toolHint(tool: string, input: unknown, customer: boolean): string {
	if (customer || !input || typeof input !== "object") return "";
	const i = input as Record<string, unknown>;
	const pick = tool === "run_shell" ? i["command"] : tool === "ask_owner" ? i["goal"] : (i["path"] ?? i["file"] ?? i["skill"]);
	return typeof pick === "string" ? short(redact(pick.replace(/\s+/g, " ").trim()), 160) : "";
}

/**
 * Turns agent run changes into Activity Log entries: one entry when a run starts, goes on, waits for the owner,
 * is interrupted or ends. Saves after each step do not add entries (same status). After a restart it reads
 * the run's last entry, so an old state is not written again.
 */
export function createRunRecorder(log: ActivityLog) {
	const seen = new Map<string, string>();

	const keyOf = (r: AgentRun) => `${r.status}|${r.stopReason ?? ""}|${r.starts}`;

	return {
		changed(run: AgentRun): void {
			const key = keyOf(run);
			const before = seen.has(run.id) ? seen.get(run.id)! : log.lastRunKey(run.id);
			seen.set(run.id, key);
			if (before === key) return;
			const f = factsOf(run);
			const title = f.title ? short(f.title, 120) : `${run.agent} task`;
			const base = { actor: run.agent, kind: "run" as const, way: f.way ?? null, platform: f.platform ?? null, runId: run.id };
			const add = (event: string, outcome: ActivityOutcome | null, summary: string) => log.add({ ...base, outcome, summary, detail: { key, event, stopReason: run.stopReason } });
			switch (run.status) {
				case "running":
					if (run.starts <= 1) add("start", null, `Started: ${title}`);
					else add("resume", null, `Went on from its last checkpoint (step ${run.steps}): ${title}`);
					return;
				case "needs_approval":
					add("wait", "waiting", `Waits for you: ${title}`);
					return;
				case "interrupted":
					add("interrupt", "stopped", `Stopped before the end at step ${run.steps}: ${run.error ?? "the run was cut off"}. It goes on only after your yes.`);
					return;
				case "finished": {
					const r = run.stopReason ?? "error";
					if (OK.has(r)) add("end", "ok", `Finished: ${title}${!f.customer && run.text ? `. ${short(run.text, 200)}` : ""}`);
					else if (STOPPED.has(r)) add("end", "stopped", `Stopped: ${title}${run.error ? `. ${run.error}` : ""}`);
					else add("end", "failed", `Ended, ${REASON[r] ?? r}: ${title}${run.error ? `. ${short(run.error, 200)}` : ""}`);
					return;
				}
			}
		},

		/** One finished tool call. */
		tool(run: AgentRun, call: { tool: string; input: unknown; ok: boolean; error?: string }): void {
			const f = factsOf(run);
			const hint = toolHint(call.tool, call.input, f.customer === true);
			log.add({
				actor: run.agent,
				kind: "tool",
				way: f.way ?? null,
				platform: f.platform ?? null,
				runId: run.id,
				ref: call.tool,
				outcome: call.ok ? "ok" : "failed",
				summary: call.ok ? `Used ${call.tool}${hint ? `: ${hint}` : ""}` : `${call.tool} did not work${hint ? ` (${hint})` : ""}: ${short(call.error ?? "no reason", 200)}`,
				detail: { tool: call.tool },
			});
		},
	};
}

/* ---------- daily summary (TASK-103) ---------- */

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What happened on one local day and what it cost, from the Activity Log, the usage log and the orders. */
export function daySummary(d: Db, day: string): DaySummary {
	const { from, to } = dayRange(day);
	const count = (where: string, ...args: string[]) => (d.prepare(`SELECT count(*) AS n FROM activity WHERE at >= ? AND at < ? AND ${where}`).get(from, to, ...args) as { n: number }).n;
	const ev = (kind: string, event: string) => count(`kind = ? AND json_extract(detail, '$.event') = ?`, kind, event);
	const runs = {
		started: ev("run", "start"),
		finished: count(`kind = 'run' AND outcome = 'ok'`),
		failed: count(`kind = 'run' AND outcome = 'failed'`),
		stopped: count(`kind = 'run' AND outcome = 'stopped' AND json_extract(detail, '$.event') = 'end'`),
		cutOff: ev("run", "interrupt"),
		waiting: count(`kind = 'run' AND outcome = 'waiting'`),
	};
	const toolCalls = count(`kind = 'tool'`);
	const toolFailures = count(`kind = 'tool' AND outcome = 'failed'`);
	const ownerAnswers = count(`kind = 'answer'`);
	const scheduled = { done: count(`kind = 'slot' AND outcome = 'ok'`), failed: count(`kind = 'slot' AND outcome = 'failed'`), asked: ev("slot", "ask") };
	const stopAll = count(`kind = 'stop_all'`);

	const ai = d
		.prepare(
			`SELECT count(*) AS calls, coalesce(sum(ok = 0), 0) AS failed, coalesce(sum(input_tokens + output_tokens), 0) AS tokens,
				coalesce(sum(CASE WHEN billing = 'api' THEN cost_usd END), 0) AS usd,
				coalesce(sum(billing = 'unknown' OR (billing = 'api' AND cost_usd IS NULL)), 0) AS unpriced
			FROM ai_usage WHERE created_at >= ? AND created_at < ?`,
		)
		.get(from, to) as { calls: number; failed: number; tokens: number; usd: number; unpriced: number };
	const byProvider = d
		.prepare(
			`SELECT provider_name AS name, billing, count(*) AS calls, coalesce(sum(input_tokens + output_tokens), 0) AS tokens,
				coalesce(sum(CASE WHEN billing = 'api' THEN cost_usd END), 0) AS usd
			FROM ai_usage WHERE created_at >= ? AND created_at < ? GROUP BY provider_name, billing ORDER BY usd DESC, tokens DESC`,
		)
		.all(from, to) as { name: string; billing: string; calls: number; tokens: number; usd: number }[];

	// Order times are UTC; read a wide window, then keep the rows of this local day.
	const [y, m, dd] = day.split("-").map(Number);
	const wideFrom = new Date(Date.UTC(y!, m! - 1, dd!) - 86_400_000).toISOString();
	const wideTo = new Date(Date.UTC(y!, m! - 1, dd!) + 2 * 86_400_000).toISOString();
	const onDay = (t: string | null) => !!t && localDay(new Date(t)) === day;
	const newOrders = (d.prepare(`SELECT created_at AS t FROM orders WHERE created_at >= ? AND created_at < ?`).all(wideFrom, wideTo) as { t: string }[]).filter((r) => onDay(r.t)).length;
	const delivered = (d.prepare(`SELECT delivered_at AS t FROM orders WHERE delivered_at >= ? AND delivered_at < ?`).all(wideFrom, wideTo) as { t: string }[]).filter((r) => onDay(r.t)).length;
	const paidPkr = (d.prepare(`SELECT amount_pkr AS a, paid_at AS t FROM order_payments WHERE paid_at >= ? AND paid_at < ?`).all(wideFrom, wideTo) as { a: number; t: string }[]).filter((r) => onDay(r.t)).reduce((n, r) => n + r.a, 0);

	const lines: string[] = [];
	if (runs.started || runs.finished || runs.failed || runs.stopped) {
		const parts = [runs.finished && `${runs.finished} finished`, runs.failed && `${runs.failed} failed`, runs.stopped && `${runs.stopped} stopped`, runs.cutOff && `${runs.cutOff} cut off (asked before going on)`, runs.waiting && `${runs.waiting} waited for you`].filter(Boolean);
		lines.push(`Agents: ${plural(runs.started, "run")} started${parts.length ? `; ${parts.join(", ")}` : ""}.`);
	}
	if (toolCalls) lines.push(`Tools: ${plural(toolCalls, "tool call")}${toolFailures ? `, ${toolFailures} did not work` : ""}.`);
	if (scheduled.asked || scheduled.done || scheduled.failed) lines.push(`Schedules: ${plural(scheduled.asked, "slot")} asked; ${scheduled.done} ran, ${scheduled.failed} failed.`);
	if (ownerAnswers) lines.push(`You answered ${plural(ownerAnswers, "question")}.`);
	if (stopAll) lines.push(`You pressed Stop all ${plural(stopAll, "time")}.`);
	if (newOrders || delivered || paidPkr) lines.push(`Orders: ${newOrders} new, ${delivered} delivered, Rs ${paidPkr.toLocaleString("en-US")} paid.`);
	if (ai.calls) {
		const cost = ai.usd > 0 ? `$${ai.usd.toFixed(2)}` : "$0.00";
		lines.push(`AI: ${plural(ai.calls, "call")}, ${ai.tokens.toLocaleString("en-US")} tokens, cost ${cost}${ai.unpriced ? ` plus ${plural(ai.unpriced, "call")} with an unknown price` : ""}${ai.failed ? `; ${ai.failed} failed` : ""}.`);
	}
	if (!lines.length) lines.push("Nothing happened on this day. No AI was used, so it cost nothing.");

	return { day, runs, toolCalls, toolFailures, ownerAnswers, scheduled, stopAll, ai: { ...ai, byProvider }, orders: { newOrders, delivered, paidPkr }, lines };
}
