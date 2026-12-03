import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createKeepAwake } from "../src/main/schedule/keep-awake";
import { createScheduler, nextSlot, patternOf } from "../src/main/schedule/scheduler";
import { tempDir } from "./helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

const MIN = 60_000;
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

function fakeBlocker() {
	const log: string[] = [];
	let n = 0;
	const on = new Set<number>();
	return {
		log,
		blocker: {
			start: (type: string) => (on.add(++n), log.push(`start ${type}`), n),
			stop: (id: number) => (on.delete(id), log.push(`stop ${id}`)),
			isStarted: (id: number) => on.has(id),
		},
	};
}

async function setup(start: string, job?: (j: string) => Promise<string>) {
	const d = openFile(join(tempDir(), "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	let t = new Date(start);
	const ran: string[] = [];
	const asked: string[] = [];
	const b = fakeBlocker();
	const keep = createKeepAwake(b.blocker);
	let awakeDuringRun: boolean | null = null;
	const s = createScheduler({
		repos,
		db: () => d,
		now: () => t,
		keepAwake: keep,
		runJob:
			job ??
			(async (j) => {
				awakeDuringRun = keep.active();
				ran.push(j);
				return "ok";
			}),
		onAsk: (slot) => asked.push(slot.id),
	});
	return {
		s,
		repos,
		d,
		ran,
		asked,
		b,
		keep,
		awake: () => awakeDuringRun,
		at: (iso: string) => (t = new Date(iso)),
		add: (ms: number) => (t = new Date(t.getTime() + ms)),
	};
}

describe("scheduler (TASK-092)", () => {
	it("time and time zone per schedule; bad zones and duplicate slots are refused", async () => {
		expect(patternOf({ time: "09:30", days: [3, 1, 1] })).toBe("30 9 * * 1,3");
		// Saturday 15:00 Karachi -> next Monday 09:30 Karachi = 04:30 UTC.
		expect(nextSlot({ time: "09:30", days: [1, 2, 3, 4, 5, 6], timeZone: "Asia/Karachi" }, new Date("2026-12-05T10:00:00Z")).toISOString()).toBe("2026-12-07T04:30:00.000Z");
		const t = await setup("2026-12-02T03:00:00Z"); // 08:00 Karachi
		const v = t.s.save({ name: "Backup", job: "backup", time: "09:00", days: EVERY_DAY, timeZone: "Asia/Karachi" });
		expect(v.nextRunAt).toBe("2026-12-02T04:00:00.000Z");
		const london = t.s.save({ name: "Backup London", job: "backup", time: "09:00", days: [1], timeZone: "Europe/London" });
		expect(london.nextRunAt).toBe("2026-12-07T09:00:00.000Z");
		expect(() => t.s.save({ name: "x", job: "backup", time: "09:00", days: [1], timeZone: "Mars/Base" })).toThrow(/not a time zone/);
		expect(() => t.s.save({ name: "Again", job: "backup", time: "09:00", days: [3], timeZone: "Asia/Karachi" })).toThrow(/already runs this job at 09:00 on Wednesday/);
		expect(() => t.s.save({ name: "x", job: "backup", time: "9:5", days: [1] })).toThrow(/HH:MM/);
		expect(() => t.s.save({ name: "x", job: "backup", time: "09:05", days: [] })).toThrow(/at least one day/);
		// Changing the same schedule is not a duplicate of itself.
		expect(t.s.save({ id: v.id, name: "Backup 2", job: "backup", time: "09:00", days: EVERY_DAY, timeZone: "Asia/Karachi" }).name).toBe("Backup 2");
	});

	it("a slot only asks; yes runs it once and keeps the PC awake only during the run; a second tick adds no duplicate", async () => {
		const t = await setup("2026-12-02T03:59:00Z");
		t.s.save({ name: "Backup", job: "backup", time: "09:00", days: EVERY_DAY, timeZone: "Asia/Karachi" });
		expect(t.s.tick()).toBe(0);
		t.at("2026-12-02T04:00:10Z");
		expect(t.s.tick()).toBe(1);
		expect(t.s.tick()).toBe(0); // next_run_at moved: no second slot
		const st = t.s.state();
		expect(st.asking).toHaveLength(1);
		expect(st.asking[0]).toMatchObject({ state: "asking", missed: false, slotAt: "2026-12-02T04:00:00.000Z", expiresAt: "2026-12-02T05:00:10.000Z" });
		expect(st.schedules[0]!.nextRunAt).toBe("2026-12-03T04:00:00.000Z");
		expect(t.ran).toEqual([]);
		expect(t.asked).toHaveLength(1);
		// The unique key blocks a second row for the same slot.
		expect(() => t.repos.scheduleSlots.create({ scheduleId: st.schedules[0]!.id, slotAt: "2026-12-02T04:00:00.000Z", state: "asking" })).toThrow(/UNIQUE/);

		const id = st.asking[0]!.id;
		expect(t.keep.active()).toBe(false);
		expect(t.s.run(id).state).toBe("running");
		expect(() => t.s.run(id)).toThrow(/already running/); // double click
		await t.s.wait(id);
		expect(t.ran).toEqual(["backup"]);
		expect(t.awake()).toBe(true);
		expect(t.keep.active()).toBe(false);
		expect(t.b.log).toEqual(["start prevent-app-suspension", "stop 1"]);
		expect(t.repos.scheduleSlots.get(id)).toMatchObject({ state: "done", result: "ok" });
		expect(() => t.s.run(id)).toThrow(/is done/);
	});

	it("no answer means no run: the question expires after 60 minutes; no also means no run", async () => {
		const t = await setup("2026-12-02T04:00:05Z");
		const v = t.s.save({ name: "Backup", job: "backup", time: "09:00", days: EVERY_DAY, timeZone: "Asia/Karachi" });
		t.repos.schedules.update(v.id, { nextRunAt: "2026-12-02T04:00:00.000Z" });
		t.s.tick();
		const id = t.s.state().asking[0]!.id;
		t.add(59 * MIN);
		t.s.tick();
		expect(t.repos.scheduleSlots.get(id)!.state).toBe("asking");
		t.add(2 * MIN);
		t.s.tick();
		expect(t.repos.scheduleSlots.get(id)).toMatchObject({ state: "expired", reason: "No answer in 60 minutes, so it did not run." });
		expect(() => t.s.run(id)).toThrow(/is expired/);
		// The next day: the owner says no.
		t.at("2026-12-03T04:00:30Z");
		t.s.tick();
		const id2 = t.s.state().asking[0]!.id;
		expect(t.s.skip(id2).state).toBe("skipped");
		expect(() => t.s.run(id2)).toThrow(/is skipped/);
		expect(t.ran).toEqual([]);
	});

	it("pause stops slots; resume counts from now, so the paused time is not missed; a failed job lets the PC sleep again", async () => {
		const t = await setup("2026-12-02T03:00:00Z", async () => {
			throw new Error("disk full");
		});
		const v = t.s.save({ name: "Backup", job: "backup", time: "09:00", days: EVERY_DAY, timeZone: "Asia/Karachi" });
		expect(t.s.pause(v.id, true).nextRunAt).toBeNull();
		t.at("2026-12-04T03:00:00Z");
		expect(t.s.tick()).toBe(0);
		expect(t.s.pause(v.id, false).nextRunAt).toBe("2026-12-04T04:00:00.000Z");
		expect(t.s.state().recent).toHaveLength(0);
		t.at("2026-12-04T04:00:20Z");
		t.s.tick();
		const id = t.s.state().asking[0]!.id;
		t.s.run(id);
		await t.s.wait(id);
		expect(t.repos.scheduleSlots.get(id)).toMatchObject({ state: "failed", result: "disk full" });
		expect(t.keep.active()).toBe(false);
	});

	it("a run cut off by a quit or crash is failed at the next launch, not run again; its schedule can be deleted", async () => {
		const t = await setup("2026-12-02T04:00:10Z", () => new Promise(() => undefined)); // never ends: Rozi "closes" mid-run
		const v = t.s.save({ name: "Backup", job: "backup", time: "09:00", days: EVERY_DAY, timeZone: "Asia/Karachi" });
		t.repos.schedules.update(v.id, { nextRunAt: "2026-12-02T04:00:00.000Z" });
		t.s.tick();
		const id = t.s.state().asking[0]!.id;
		t.s.run(id);
		expect(() => t.s.remove(v.id)).toThrow(/running now/);
		// The next launch: a new scheduler on the same database.
		const again = createScheduler({ repos: t.repos, db: () => t.d, runJob: async () => "ok", now: () => new Date("2026-12-02T05:00:00Z") });
		expect(again.recover()).toBe(1);
		expect(t.repos.scheduleSlots.get(id)).toMatchObject({ state: "failed", result: expect.stringMatching(/^Rozi closed during the run/) });
		expect(again.recover()).toBe(0);
		expect(() => again.run(id)).toThrow(/is failed/);
		again.remove(v.id);
		expect(again.state().schedules).toHaveLength(0);
	});

	it("a job this version cannot run gets a skipped slot with the reason, and never asks", async () => {
		const t = await setup("2026-12-02T03:00:00Z");
		// Every job in JOBS is built now (Epic 7B); a saved job this version does not know is still skipped.
		const v = t.s.save({ name: "Old job", job: "backup", time: "09:00", days: EVERY_DAY, timeZone: "Asia/Karachi" });
		t.d.prepare("UPDATE schedules SET job = 'old-job' WHERE id = ?").run(v.id);
		t.at("2026-12-02T04:00:30Z");
		t.s.tick();
		expect(t.s.state().asking).toHaveLength(0);
		expect(t.s.state().recent[0]).toMatchObject({ state: "skipped", reason: "old-job is not built yet, so nothing ran." });
		expect(t.asked).toHaveLength(0);
	});
});

describe("missed slots (TASK-093)", () => {
	it("ask: one question for the last missed slot after Rozi was closed; skip: recorded, never run", async () => {
		const t = await setup("2026-12-02T03:00:00Z");
		const a = t.s.save({ name: "Ask", job: "backup", time: "09:00", days: EVERY_DAY, timeZone: "Asia/Karachi", missedPolicy: "ask" });
		const k = t.s.save({ name: "Skip", job: "backup", time: "10:00", days: EVERY_DAY, timeZone: "Asia/Karachi", missedPolicy: "skip" });
		// Rozi was closed for 3 days. It starts at 12:00 Karachi on 5 Dec.
		t.at("2026-12-05T07:00:00Z");
		t.s.tick("launch");
		const slots = t.s.state().recent;
		const ask = slots.find((x) => x.scheduleId === a.id)!;
		const skip = slots.find((x) => x.scheduleId === k.id)!;
		expect(slots).toHaveLength(2);
		expect(ask).toMatchObject({ state: "asking", missed: true, slotAt: "2026-12-05T04:00:00.000Z" });
		expect(ask.reason).toMatch(/^4 slots were missed; the last one was .*\. Rozi was closed or the PC slept \(found at launch\)\. Run it now\?$/);
		expect(skip).toMatchObject({ state: "skipped", missed: true, slotAt: "2026-12-05T05:00:00.000Z" });
		expect(skip.reason).toMatch(/This schedule skips missed slots\.$/);
		expect(t.ran).toEqual([]);
		expect(t.s.state().schedules.map((s) => s.nextRunAt)).toEqual(["2026-12-06T04:00:00.000Z", "2026-12-06T05:00:00.000Z"]);
	});

	it("simulated sleep: a slot that came due while the PC slept is missed at resume, not run on time", async () => {
		const t = await setup("2026-12-02T03:50:00Z");
		t.s.save({ name: "Ask", job: "backup", time: "09:00", days: EVERY_DAY, timeZone: "Asia/Karachi", missedPolicy: "ask" });
		t.s.tick();
		// The PC sleeps from 08:50 to 09:20 Karachi time. The timer could not fire.
		t.at("2026-12-02T04:20:00Z");
		t.s.tick("resume");
		const slot = t.s.state().asking[0]!;
		expect(slot).toMatchObject({ missed: true, state: "asking" });
		expect(slot.reason).toMatch(/^Missed: .*found at resume\)\. Run it now\?$/);
		// Within the grace time the slot is on time, not missed.
		const u = await setup("2026-12-02T03:50:00Z");
		u.s.save({ name: "Ask", job: "backup", time: "09:00", days: EVERY_DAY, timeZone: "Asia/Karachi" });
		u.at("2026-12-02T04:01:30Z");
		u.s.tick();
		expect(u.s.state().asking[0]!.missed).toBe(false);
	});
});

describe("keep the PC awake (TASK-094)", () => {
	it("one blocker for many runs; it stops with the last run, and at quit", () => {
		const b = fakeBlocker();
		const k = createKeepAwake(b.blocker);
		expect(k.active()).toBe(false);
		k.acquire();
		k.acquire();
		expect(k.active()).toBe(true);
		k.release();
		expect(k.active()).toBe(true);
		k.release();
		expect(k.active()).toBe(false);
		k.release(); // extra release does nothing
		k.acquire();
		k.releaseAll();
		expect(k.active()).toBe(false);
		expect(b.log).toEqual(["start prevent-app-suspension", "stop 1", "start prevent-app-suspension", "stop 2"]);
	});
});
