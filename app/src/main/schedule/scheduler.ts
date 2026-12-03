import { randomUUID } from "node:crypto";
import { Cron } from "croner";
import { ASK_MINUTES, GRACE_MINUTES, jobInfo, ScheduleInput, type ScheduleView, type SchedulesState, type SlotView } from "@shared/ipc/schedules";
import type { Schedule, ScheduleSlot } from "@shared/models";
import type { Db } from "../db/connection";
import type { Repos } from "../db/repos";

/**
 * Scheduler engine (TASK-092, TASK-093, PLAN section 6). Pure code with an injected clock; the Electron
 * side (timers, resume from sleep, keep awake) is in ./index.ts.
 *
 * tick() looks at every schedule that is not paused:
 * - next_run_at is in the future: nothing.
 * - next_run_at came due at most GRACE_MINUTES ago: a slot row "asking". It runs only after the owner's yes.
 * - next_run_at is older (the PC slept, or Rozi was closed): the slot was missed. One row for the last
 *   missed slot: "asking" when the schedule says ask, "skipped" when it says skip. Never a silent run.
 * - A job that is not built yet gets a "skipped" row with the reason.
 * Then next_run_at moves to the next slot after now. A late timer is the same as a missed slot.
 * The unique key (schedule_id, slot_at) blocks a duplicate slot row; a second tick for the same slot does nothing.
 * An asking slot with no answer for ASK_MINUTES expires and does not run.
 */

export class ScheduleError extends Error {}

const MIN = 60_000;
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** A croner pattern for a time and weekdays: "30 9 * * 1,2,3". */
export function patternOf(s: Pick<Schedule, "time" | "days">): string {
	const [h, m] = s.time.split(":").map(Number);
	return `${m} ${h} * * ${[...new Set(s.days)].sort().join(",")}`;
}

/** The first slot strictly after `after`. Throws a ScheduleError for a bad time zone. */
export function nextSlot(s: Pick<Schedule, "time" | "days" | "timeZone">, after: Date): Date {
	let next: Date | null;
	try {
		next = new Cron(patternOf(s), { timezone: s.timeZone, paused: true }).nextRun(after);
	} catch {
		throw new ScheduleError(`"${s.timeZone}" is not a time zone Rozi knows. Use a name like Asia/Karachi.`);
	}
	if (!next) throw new ScheduleError("This schedule has no next time.");
	return next;
}

/** "09:30 Karachi time" style text for a slot, in the schedule's zone. */
export function slotText(iso: string, timeZone: string): string {
	try {
		return new Date(iso).toLocaleString("en-GB", { timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
	} catch {
		return iso;
	}
}

export type JobRunner = (job: string) => Promise<string>;

export function createScheduler(deps: {
	repos: Pick<Repos, "schedules" | "scheduleSlots">;
	db: () => Db;
	/** Runs one job and returns a short result for the owner. Throws on failure. */
	runJob: JobRunner;
	keepAwake?: { acquire(): void; release(): void; active(): boolean };
	now?: () => Date;
	onChange?: () => void;
	/** A slot now waits for the owner's yes. */
	onAsk?: (slot: SlotView) => void;
	/** A run after the owner's yes ended: done or failed (TASK-097 notifications). */
	onFinish?: (slot: SlotView) => void;
	log?: (level: "info" | "warn" | "error", text: string) => void;
}) {
	const { schedules, scheduleSlots } = deps.repos;
	const now = () => deps.now?.() ?? new Date();
	const log = (level: "info" | "warn" | "error", text: string) => deps.log?.(level, text);
	const changed = () => deps.onChange?.();
	const runs = new Map<string, Promise<void>>();

	const expiresAt = (s: ScheduleSlot) => (s.state === "asking" ? new Date(Date.parse(s.createdAt) + ASK_MINUTES * MIN).toISOString() : null);
	const slotView = (s: ScheduleSlot, sch?: Schedule | null): SlotView => {
		const parent = sch ?? schedules.get(s.scheduleId);
		return {
			id: s.id,
			scheduleId: s.scheduleId,
			scheduleName: parent?.name ?? "(removed)",
			job: parent?.job ?? "",
			slotAt: s.slotAt,
			state: s.state,
			missed: s.missed,
			reason: s.reason,
			result: s.result,
			expiresAt: expiresAt(s),
			decidedAt: s.decidedAt,
			finishedAt: s.finishedAt,
		};
	};
	const slotsOf = (scheduleId: string) => scheduleSlots.list({ where: { scheduleId }, orderBy: "slotAt" });
	const scheduleView = (s: Schedule): ScheduleView => {
		const info = jobInfo(s.job);
		const last = slotsOf(s.id)[0] ?? null;
		return {
			id: s.id,
			name: s.name,
			job: s.job,
			jobLabel: info?.label ?? s.job,
			jobReady: info?.ready ?? false,
			time: s.time,
			days: s.days,
			timeZone: s.timeZone,
			missedPolicy: s.missedPolicy,
			paused: s.paused,
			nextRunAt: s.nextRunAt,
			lastSlot: last ? slotView(last, s) : null,
		};
	};
	const mustGet = (id: string): Schedule => {
		const s = schedules.get(id);
		if (!s) throw new ScheduleError("Schedule not found.");
		return s;
	};
	const mustSlot = (id: string): ScheduleSlot => {
		const s = scheduleSlots.get(id);
		if (!s) throw new ScheduleError("Slot not found.");
		return s;
	};

	/** Adds a slot row. false: a row for this slot is already there (duplicate slot). */
	function addSlot(s: Schedule, slotAt: string, state: "asking" | "skipped", missed: boolean, reason: string | null): ScheduleSlot | null {
		try {
			// The scheduler's clock, not the repo's: the question expires ASK_MINUTES after created_at.
			const id = randomUUID();
			const at = now().toISOString();
			deps
				.db()
				.prepare("INSERT INTO schedule_slots (id, schedule_id, slot_at, state, missed, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
				.run(id, s.id, slotAt, state, missed ? 1 : 0, reason, at, at);
			return mustSlot(id);
		} catch (err) {
			if (/UNIQUE/i.test((err as Error).message)) return null;
			throw err;
		}
	}

	/** One schedule: is a slot due? */
	function due(s: Schedule, t: Date, why: string): boolean {
		if (s.paused || !s.nextRunAt) return false;
		const first = new Date(s.nextRunAt);
		if (first.getTime() > t.getTime()) return false;
		// The last slot that is not in the future, and how many were passed.
		let last = first;
		let count = 1;
		for (let n = nextSlot(s, last); n.getTime() <= t.getTime() && count < 1000; n = nextSlot(s, n)) {
			last = n;
			count++;
		}
		const late = t.getTime() - last.getTime() > GRACE_MINUTES * MIN;
		const info = jobInfo(s.job);
		const when = slotText(last.toISOString(), s.timeZone);
		let made: ScheduleSlot | null;
		if (!info?.ready) {
			made = addSlot(s, last.toISOString(), "skipped", late, `${info?.label ?? s.job} is not built yet, so nothing ran.`);
		} else if (late) {
			const reason = `${count > 1 ? `${count} slots were missed; the last one was` : "Missed:"} ${when}. Rozi was closed or the PC slept (found at ${why}).`;
			made = addSlot(s, last.toISOString(), s.missedPolicy === "ask" ? "asking" : "skipped", true, s.missedPolicy === "ask" ? `${reason} Run it now?` : `${reason} This schedule skips missed slots.`);
		} else {
			made = addSlot(s, last.toISOString(), "asking", false, null);
		}
		schedules.update(s.id, { nextRunAt: nextSlot(s, t).toISOString() });
		if (made) {
			log("info", `schedule "${s.name}": slot ${last.toISOString()} -> ${made.state}${made.missed ? " (missed)" : ""} [${why}]`);
			if (made.state === "asking") deps.onAsk?.(slotView(made, s));
		}
		return true;
	}

	/** Asking slots with no answer in time: expired, no run. */
	function expire(t: Date): number {
		let n = 0;
		for (const s of scheduleSlots.list({ where: { state: "asking" } })) {
			if (Date.parse(s.createdAt) + ASK_MINUTES * MIN > t.getTime()) continue;
			const r = deps
				.db()
				.prepare("UPDATE schedule_slots SET state = 'expired', reason = ?, finished_at = ?, updated_at = ? WHERE id = ? AND state = 'asking'")
				.run(`No answer in ${ASK_MINUTES} minutes, so it did not run.`, t.toISOString(), t.toISOString(), s.id);
			if (Number(r.changes) === 1) {
				n++;
				log("info", `slot ${s.id} expired with no answer`);
			}
		}
		return n;
	}

	/** Checks every schedule. why: "launch", "minute", "resume", "clock-gap", ... */
	function tick(why = "minute"): number {
		const t = now();
		let n = expire(t);
		for (const s of schedules.list({ orderBy: "createdAt", desc: false })) {
			try {
				if (due(s, t, why)) n++;
			} catch (err) {
				log("error", `schedule "${s.name}": ${(err as Error).message}`);
			}
		}
		if (n) changed();
		return n;
	}

	function checkDuplicate(input: { id?: string; job: string; time: string; days: number[]; timeZone: string }) {
		for (const o of schedules.list({ where: { job: input.job } })) {
			if (o.id === input.id || o.time !== input.time || o.timeZone !== input.timeZone) continue;
			const both = o.days.filter((d) => input.days.includes(d));
			if (both.length) throw new ScheduleError(`"${o.name}" already runs this job at ${o.time} on ${both.map((d) => DAY_NAMES[d]).join(", ")}. Two slots at the same time are not allowed.`);
		}
	}

	async function runSlot(slot: ScheduleSlot, sch: Schedule): Promise<void> {
		deps.keepAwake?.acquire();
		log("info", `schedule "${sch.name}": run started (slot ${slot.slotAt})`);
		try {
			const result = await deps.runJob(sch.job);
			scheduleSlots.update(slot.id, { state: "done", result: result.slice(0, 500), finishedAt: now().toISOString() });
			log("info", `schedule "${sch.name}": run done`);
		} catch (err) {
			scheduleSlots.update(slot.id, { state: "failed", result: (err as Error).message.slice(0, 500), finishedAt: now().toISOString() });
			log("error", `schedule "${sch.name}": run failed: ${(err as Error).message}`);
		} finally {
			deps.keepAwake?.release();
			runs.delete(slot.id);
			changed();
			const ended = scheduleSlots.get(slot.id);
			if (ended) {
				try {
					deps.onFinish?.(slotView(ended, sch));
				} catch {
					// Telling the owner must not break the scheduler.
				}
			}
		}
	}

	return {
		tick,

		/**
		 * At launch, before the first tick: a slot still "running" belongs to a run that ended with Rozi
		 * (quit, crash or power cut). It becomes "failed" and does not run again by itself.
		 */
		recover(): number {
			const t = now().toISOString();
			const r = deps
				.db()
				.prepare("UPDATE schedule_slots SET state = 'failed', result = 'Rozi closed during the run, so it did not finish. It does not run again by itself.', finished_at = ?, updated_at = ? WHERE state = 'running'")
				.run(t, t);
			const n = Number(r.changes);
			if (n) {
				log("warn", `${n} scheduled run(s) were cut off when Rozi last closed`);
				changed();
			}
			return n;
		},

		state(): SchedulesState {
			const all = schedules.list({ orderBy: "createdAt", desc: false });
			const byId = new Map(all.map((s) => [s.id, s]));
			const recent = scheduleSlots.list({ orderBy: "slotAt", limit: 30 });
			return {
				schedules: all.map(scheduleView),
				asking: scheduleSlots.list({ where: { state: "asking" }, orderBy: "slotAt" }).map((s) => slotView(s, byId.get(s.scheduleId))),
				recent: recent.map((s) => slotView(s, byId.get(s.scheduleId))),
				keepingAwake: deps.keepAwake?.active() ?? false,
			};
		},

		/** Adds or changes a schedule. The next slot is counted from now, so a change is never a missed slot. */
		save(raw: ScheduleInput): ScheduleView {
			const input = ScheduleInput.parse(raw);
			const days = [...new Set(input.days)].sort();
			const next = nextSlot({ ...input, days }, now()); // checks the time zone too
			checkDuplicate({ ...input, days });
			const fields = { name: input.name, job: input.job, time: input.time, days, timeZone: input.timeZone, missedPolicy: input.missedPolicy };
			let s: Schedule;
			if (input.id) {
				const cur = mustGet(input.id);
				s = schedules.update(cur.id, { ...fields, nextRunAt: cur.paused ? null : next.toISOString() })!;
			} else {
				s = schedules.create({ ...fields, way: null, paused: false, nextRunAt: next.toISOString() });
			}
			changed();
			return scheduleView(s);
		},

		/** Pause: no slots. Resume: the next slot is counted from now, so the paused time is not "missed". */
		pause(id: string, paused: boolean): ScheduleView {
			const s = mustGet(id);
			const next = paused ? null : nextSlot(s, now()).toISOString();
			const out = schedules.update(id, { paused, nextRunAt: next })!;
			changed();
			return scheduleView(out);
		},

		remove(id: string): void {
			mustGet(id);
			if (slotsOf(id).some((x) => x.state === "running")) throw new ScheduleError("This schedule is running now. Wait until it ends.");
			schedules.remove(id);
			changed();
		},

		/** The owner's yes. Only an asking slot that has not expired starts, and only once (a double click runs once). */
		run(id: string): SlotView {
			const slot = mustSlot(id);
			const t = now();
			if (slot.state === "asking" && Date.parse(slot.createdAt) + ASK_MINUTES * MIN <= t.getTime()) {
				expire(t);
				changed();
				throw new ScheduleError(`This slot waited more than ${ASK_MINUTES} minutes, so it expired. It will ask again at the next time.`);
			}
			const sch = mustGet(slot.scheduleId);
			if (!jobInfo(sch.job)?.ready) throw new ScheduleError(`${jobInfo(sch.job)?.label ?? sch.job} is not built yet.`);
			const r = deps
				.db()
				.prepare("UPDATE schedule_slots SET state = 'running', decided_at = ?, updated_at = ? WHERE id = ? AND state = 'asking'")
				.run(t.toISOString(), t.toISOString(), id);
			if (Number(r.changes) !== 1) throw new ScheduleError(slot.state === "running" ? "This slot is already running." : `This slot is ${slot.state}. It cannot run now.`);
			const running = mustSlot(id);
			runs.set(id, runSlot(running, sch));
			changed();
			return slotView(running, sch);
		},

		/** The owner's no. */
		skip(id: string): SlotView {
			const t = now().toISOString();
			const r = deps
				.db()
				.prepare("UPDATE schedule_slots SET state = 'skipped', reason = COALESCE(reason || ' ', '') || 'You said no.', decided_at = ?, finished_at = ?, updated_at = ? WHERE id = ? AND state = 'asking'")
				.run(t, t, t, id);
			if (Number(r.changes) !== 1) throw new ScheduleError(`This slot is ${mustSlot(id).state}. Only a slot that asks can be skipped.`);
			changed();
			return slotView(mustSlot(id));
		},

		/** For tests and the dev check: waits until a started run ends. */
		wait: (id: string) => runs.get(id) ?? Promise.resolve(),
		running: () => runs.size,
	};
}

export type Scheduler = ReturnType<typeof createScheduler>;
