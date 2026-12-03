import { BrowserWindow } from "electron";
import { agentsChannels, agentsEvents } from "@shared/ipc/agents";
import type { AgentRun } from "@shared/models";
import { aiStore, tokenBudget } from "../ai";
import { agentHost, existingRunQueue, runQueue, stopAllAgents } from "../agents";
import { agentsOverview } from "../agents/overview";
import { localDay } from "../dashboard/dashboard";
import { db } from "../db/connection";
import { repos } from "../db/repos";
import { handle } from "./register";

/** Tells open windows to fetch the queue again. */
export function notifyQueueChanged(): void {
	for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(agentsEvents.changed);
}

export function registerAgentsIpc(): void {
	handle(agentsChannels.queue, () => ({ entries: runQueue().list().filter((e) => e.state !== "done"), limits: aiStore.limits.list() }));
	handle(agentsChannels.consent, ({ id, yes }) => {
		runQueue().consent(id, yes);
		return { ok: true as const };
	});
	// TASK-102: live token use and limits, from the budget, the usage log and the running runs.
	handle(agentsChannels.overview, () => {
		const live = agentHost()
			.liveIds()
			.map((id) => repos.agentRuns.get(id))
			.filter((r): r is AgentRun => !!r);
		const keys = aiStore
			.list()
			.filter((p) => p.moneyCap)
			.map((p) => ({ id: p.id, name: p.name, ...p.moneyCap! }));
		const queued = existingRunQueue()?.list().filter((e) => e.state !== "done" && e.state !== "running").length ?? 0;
		return agentsOverview(db(), { day: localDay(new Date()), budget: tokenBudget().status(), keys, limits: aiStore.limits.list(), live, queued });
	});
	handle(agentsChannels.stopAll, () => stopAllAgents("window"));
	handle(agentsChannels.stop, ({ id }) => {
		agentHost().stop(id);
		return { ok: true as const };
	});
}
