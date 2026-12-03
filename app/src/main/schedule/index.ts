import { BrowserWindow, powerMonitor, powerSaveBlocker } from "electron";
import { jobInfo, schedulesChannels, schedulesEvents, type SlotView } from "@shared/ipc/schedules";
import { appFolders } from "../app/folders";
import { writeLog } from "../app/logger";
import { createBackup } from "../db/backup";
import { db } from "../db/connection";
import { repos } from "../db/repos";
import { handle } from "../ipc/register";
import { createKeepAwake, type KeepAwake } from "./keep-awake";
import { createScheduler, type Scheduler } from "./scheduler";
import { approvalHub } from "../approvals/hub";
import { activity } from "../activity";
import { testHooksOn } from "../ipc/test-hooks";
import type { RunTask } from "../agents/host";

/**
 * The app's scheduler (Epic 4A). Checks at launch, every 20 seconds (so at least each minute), at resume
 * from sleep, and when the wall clock jumps (a lost resume event). Works with the window hidden in the tray:
 * it lives in main, not in the page.
 */

const TICK_MS = 20_000;
const GAP_MS = 90_000;

let keep: KeepAwake | null = null;
let instance: Scheduler | null = null;
let timer: NodeJS.Timeout | null = null;

export function keepAwake(): KeepAwake {
	keep ??= createKeepAwake(powerSaveBlocker, (t) => writeLog("schedule", "info", t));
	return keep;
}

const tell = () => {
	for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(schedulesEvents.changed);
	approvalHub.changed();
};

/** The jobs a schedule can run. Only ready jobs get here (shared/ipc/schedules.ts JOBS). */
async function runJob(job: string): Promise<string> {
	switch (job) {
		case "backup": {
			const b = await createBackup(db(), appFolders().backups, "scheduled");
			return `Backup made: ${b.path.split(/[\\/]/).pop()}`;
		}
		case "market-finder": {
			// TASK-129: the "not checked yet" seed ways first, then one look for a new way. New ways stay off.
			const { runMarketFinder } = await import("../ways/agents");
			return runMarketFinder();
		}
		case "idea-judge": {
			// TASK-134: scores new demand items as ideas; the owner approves on the Ideas page.
			const { runIdeaJudge } = await import("../ideas");
			return runIdeaJudge();
		}
		case "demand-scout": {
			// TASK-132: one run; it stores cited demand items (evidence store).
			const { runDemandScout } = await import("../evidence");
			return runDemandScout();
		}
		case "test-agent": {
			// TASK-091 check only: a scheduled agent run through the run queue (keep awake, limits, Stop all).
			if (!testHooksOn()) throw new Error("The test agent job runs only in a dev build with test hooks on.");
			const { runQueue } = await import("../agents");
			const task: RunTask = { agent: "checker", title: "Scheduled test agent", way: "test-way", slot: "main", system: "You are a test agent.", prompt: "Do the steps, then say done.", toolNames: ["run_shell"], maxSteps: 8, runTokens: 100_000 };
			const q = runQueue();
			const r = await q.wait(q.add(task));
			if (r?.status === "finished" && r.stopReason === "done") return `Test agent finished: ${r.text ?? ""}`;
			throw new Error(`The test agent did not finish (${r?.stopReason ?? r?.status ?? "it did not start"}${r?.error ? `: ${r.error}` : ""}).`);
		}
		default:
			throw new Error(`Rozi has no job "${job}".`);
	}
}

export function scheduler(): Scheduler {
	instance ??= createScheduler({
		repos,
		db,
		runJob,
		keepAwake: keepAwake(),
		onChange: tell,
		onAsk: (s) => {
			writeLog("schedule", "info", `"${s.scheduleName}" asks to run${s.missed ? " (missed slot)" : ""}. Open Approvals or Schedules to say yes or no.`);
			activity().add({ actor: "scheduler", kind: "slot", ref: s.id, outcome: "waiting", summary: `"${s.scheduleName}" asks to run${s.missed ? " (a missed slot)" : ""}.`, detail: { event: "ask" } });
		},
		onFinish: (s) => {
			activity().add({ actor: "scheduler", kind: "slot", ref: s.id, outcome: s.state === "done" ? "ok" : "failed", summary: `"${s.scheduleName}" ${s.state === "done" ? "ran" : "failed"}${s.result ? `: ${s.result}` : "."}`, detail: { event: "end" } });
			approvalHub.slotFinished(s);
		},
		log: (level, text) => writeLog("schedule", level, text),
	});
	return instance;
}

export function registerScheduleIpc(): void {
	handle(schedulesChannels.state, () => scheduler().state());
	handle(schedulesChannels.save, (input) => {
		if (jobInfo(input.job)?.devOnly && !testHooksOn()) throw new Error("This job is for dev checks only.");
		return scheduler().save(input);
	});
	handle(schedulesChannels.pause, ({ id, paused }) => scheduler().pause(id, paused));
	handle(schedulesChannels.remove, ({ id }) => {
		scheduler().remove(id);
		return { ok: true as const };
	});
	// The owner's answer on the Schedules page, in the Activity Log (the Approvals page logs its own).
	const answered = (v: SlotView, word: string) => (activity().add({ actor: "owner", kind: "answer", ref: v.id, summary: `Answered "${word}": Run "${v.scheduleName}" now?`, detail: { source: "schedule", action: word === "Yes" ? "yes" : "no" } }), v);
	handle(schedulesChannels.run, ({ id }) => answered(scheduler().run(id), "Yes"));
	handle(schedulesChannels.skip, ({ id }) => answered(scheduler().skip(id), "No"));
	handle(schedulesChannels.zone, () => ({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Karachi" }));
}

/** Starts the checks. Call once, after the database is open. */
export function startScheduler(): void {
	const s = scheduler();
	const safeTick = (why: string) => {
		try {
			s.tick(why);
		} catch (err) {
			writeLog("schedule", "error", `check failed (${why})`, err);
		}
	};
	try {
		s.recover();
	} catch (err) {
		writeLog("schedule", "error", "could not close runs cut off at the last quit", err);
	}
	safeTick("launch");
	let last = Date.now();
	timer = setInterval(() => {
		const t = Date.now();
		safeTick(t - last > GAP_MS ? "clock-gap" : "minute");
		last = t;
	}, TICK_MS);
	powerMonitor.on("resume", () => {
		writeLog("schedule", "info", "the PC woke up");
		safeTick("resume");
	});
	powerMonitor.on("suspend", () => writeLog("schedule", "info", "the PC is going to sleep; nothing runs until it wakes"));
}

/** On quit: stop the checks and let the PC sleep again. */
export function stopScheduler(): void {
	if (timer) clearInterval(timer);
	timer = null;
	keep?.releaseAll();
}
