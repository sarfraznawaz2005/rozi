import { BrowserWindow } from "electron";
import { activityChannels, activityEvents, ActivityQuery } from "@shared/ipc/activity";
import { writeLog } from "../app/logger";
import { localDay } from "../dashboard/dashboard";
import { db } from "../db/connection";
import { handle } from "../ipc/register";
import { createActivityLog, createRunRecorder, daySummary, type ActivityLog } from "./activity";

/** The app's Activity Log (TASK-099) and daily summary (TASK-103). */
let log: ActivityLog | null = null;
let recorder: ReturnType<typeof createRunRecorder> | null = null;
let pushTimer: NodeJS.Timeout | null = null;

/** Many entries can come at once (tool calls); the window is told at most 4 times a second. */
const pushChanged = () => {
	if (pushTimer) return;
	pushTimer = setTimeout(() => {
		pushTimer = null;
		for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(activityEvents.changed);
	}, 250);
	pushTimer.unref?.();
};

export function activity(): ActivityLog {
	log ??= createActivityLog({ getDb: db, onAdd: pushChanged, log: (text, err) => writeLog("activity", "error", text, err) });
	return log;
}

export function runRecorder(): ReturnType<typeof createRunRecorder> {
	recorder ??= createRunRecorder(activity());
	return recorder;
}

export function registerActivityIpc(): void {
	handle(activityChannels.list, (q) => {
		const p = ActivityQuery.parse(q);
		return { ...activity().list(p), facets: activity().facets() };
	});
	handle(activityChannels.summary, (input) => daySummary(db(), input?.day ?? localDay(new Date())));
}
