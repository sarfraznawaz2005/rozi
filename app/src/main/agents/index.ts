import { app, BrowserWindow, utilityProcess } from "electron";
import { join } from "node:path";
import { mainDir } from "../app/main-dir";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import type { ModelSlot } from "@shared/ipc/ai";
import { DEFAULT_SHELL_MODE, ShellMode } from "@shared/ipc/settings";
import { SUBSCRIPTION_AVAILABLE, subscriptionRunner as buildSubscriptionRunner } from "@edition";
import { aiStore, images, priceBook, tokenBudget } from "../ai";
import { getSetup } from "../setup/setup";
import { createProviderAdapter } from "../ai/providers";
import { appFolders } from "../app/folders";
import { writeLog } from "../app/logger";
import { repos } from "../db/repos";
import { readPage, webSearch } from "../web";
import { by, submitFinding } from "../ways/agents";
import { demandOp, guardRead } from "../evidence";
import { bannedSite } from "@shared/evidence/evidence";
import { ledger } from "../evidence/ledger";
import { KEYS } from "../settings/settings";
import { createAgentHost, type AgentHost, type WorkerHandle } from "./host";
import { createRunQueue, probeWith, type RunQueue } from "./queue";
import { keepAwake } from "../schedule";
import { approvalHub } from "../approvals/hub";
import { activity, runRecorder } from "../activity";
import { createSkillStore } from "./skills";
import { abortDirectCalls } from "../ideas/stopped";
import { agentsEvents } from "@shared/ipc/agents";
import { cleanEnv } from "./tools/shell";
import { credentialStore } from "../broker";
import { browser, closeAllBrowsers } from "../browser";
import { testHooksOn } from "../ipc/test-hooks";
import type { FromWorker } from "./worker/protocol";
import { createApiRunner, type StepUsageRow } from "./api-runner";
import type { AgentRunner } from "./runner";

let api: AgentRunner | null = null;
let sub: AgentRunner | null = null;

/** One usage row per model call (ApiRunner) or per run (SubscriptionRunner). */
function recordRow(row: Omit<StepUsageRow, "target"> & { target: { kind: StepUsageRow["target"]["kind"]; modelId: string; providerId: string; providerName: string } }): void {
	try {
		aiStore.recordUsage({
			providerId: row.target.providerId,
			providerKind: row.target.kind,
			providerName: row.target.providerName,
			model: row.target.modelId,
			slot: row.slot,
			purpose: `agent.${row.agent}`,
			ok: row.ok,
			error: row.error,
			...row.usage,
			costUsd: row.costUsd,
			billing: row.billing,
			durationMs: row.durationMs,
			runId: row.runId,
		});
	} catch (err) {
		writeLog("ai", "error", "could not record agent usage", err);
	}
}

/** The app's ApiRunner: the slot's provider from AI providers, prices from the price book, one usage row per step. */
export function apiRunner(): AgentRunner {
	api ??= createApiRunner({
		resolve: async (slot) => {
			const r = aiStore.resolveSlot(slot);
			const adapter = createProviderAdapter(await aiStore.toConfig(r.provider));
			return { model: adapter.createModel(r.modelId), kind: r.kind, modelId: r.modelId, providerId: r.provider.id, providerName: r.provider.name };
		},
		price: (kind, modelId) => priceBook().price(kind, modelId),
		record: recordRow,
	});
	return api;
}

/** The app's SubscriptionRunner (personal build only). */
export function subscriptionRunner(): AgentRunner {
	sub ??= buildSubscriptionRunner({
		resolve: async (slot) => {
			const r = aiStore.resolveSlot(slot);
			return { kind: r.kind, modelId: r.modelId, providerId: r.provider.id, providerName: r.provider.name };
		},
		price: (kind, modelId) => priceBook().price(kind, modelId),
		record: recordRow,
	});
	return sub;
}

/** The runner for a slot: the Claude subscription goes through the SubscriptionRunner, everything else through the ApiRunner. */
export function runnerFor(slot: ModelSlot): AgentRunner {
	const kind = aiStore.resolveSlot(slot).kind;
	if (kind === "claude-subscription") {
		if (!SUBSCRIPTION_AVAILABLE) throw new Error("The Claude subscription is not part of this build of Rozi.");
		return subscriptionRunner();
	}
	return apiRunner();
}

/** The owner's shell setting, read fresh for each run. */
export function currentShellMode(): ShellMode {
	const p = ShellMode.safeParse(repos.settings.get(KEYS.shellMode));
	return p.success ? p.data : DEFAULT_SHELL_MODE;
}

/** One utilityProcess per run. It gets no API keys or tokens in its environment. */
function spawnWorker(): WorkerHandle {
	const entry = join(mainDir(import.meta.url), "agent-worker.js");
	const child = utilityProcess.fork(entry, [], { serviceName: "rozi-agent", stdio: "pipe", env: cleanEnv(process.env) as Record<string, string> });
	let stderr = "";
	child.stderr?.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
	return {
		get pid() {
			return child.pid;
		},
		post: (m) => child.postMessage(m),
		onMessage: (fn) => child.on("message", (m: FromWorker) => fn(m)),
		onExit: (fn) =>
			child.on("exit", (code) => {
				if (code !== 0 && stderr) writeLog("agents", "warn", `worker exited with ${code}: ${stderr}`);
				fn(code);
			}),
		kill: () => void child.kill(),
	};
}

let host: AgentHost | null = null;

const tellWindows = () => {
	for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(agentsEvents.changed);
};

/** The app's agent host. Runs live in agent_runs; work folders are under projects/runs. */
export function agentHost(): AgentHost {
	host ??= createAgentHost({
		repos,
		spawn: spawnWorker,
		resolve: async (slot, data, opts) => {
			const r = aiStore.resolveSlot(slot, data, opts);
			const target = { kind: r.kind, modelId: r.modelId, providerId: r.provider.id, providerName: r.provider.name };
			if (r.kind === "claude-subscription") {
				if (!SUBSCRIPTION_AVAILABLE) throw new Error("The Claude subscription is not part of this build of Rozi.");
				return { runner: "subscription", target };
			}
			const adapter = createProviderAdapter(await aiStore.toConfig(r.provider));
			return { runner: "api", target, model: adapter.createModel(r.modelId) as LanguageModelV4 };
		},
		price: (kind, modelId) => priceBook().price(kind, modelId),
		record: (row) => recordRow(row as Parameters<typeof recordRow>[0]),
		shellMode: currentShellMode,
		workRoot: join(appFolders().projects, "runs"),
		budget: tokenBudget(),
		// app/skills in dev, inside app.asar when packaged (electron-builder.yml `files`).
		skills: createSkillStore(join(app.getAppPath(), "skills")),
		limits: aiStore.limits,
		moneyCap: aiStore.moneyCap,
		// TASK-109: the image tool only while "Make images with AI" is on; main makes the image and counts it.
		aiImagesOn: () => getSetup(repos).aiImages,
		image: (runId, input, o) => images().make(input, { purpose: `image for agent run ${runId}`, customer: o.customer }),
		// TASK-114: the secret broker. The run sends a handle; main uses the value and returns redacted text.
		credential: (_runId, handle, service, input) => credentialStore().use(handle, service, input),
		// TASK-117/119/122: page actions go to the browser manager in main, on the task's own sites.
		browser: (runId, op, site, args, scope) => {
			if (op !== "goto" && op !== "snapshot" && op !== "click" && op !== "type" && op !== "screenshot") throw new Error(`Unknown page action "${op}".`);
			const a = { ...(args as Record<string, unknown>) };
			if (op === "snapshot") a["maxChars"] = browser().snapshotMax;
			return browser().act(site, op, a as never, { runId, agent: scope.agent, sites: scope.sites });
		},
		// Epic 6C: read-only web tools; main does the network work and keeps the search key.
		web: async (runId, op, args, scope) => {
			const a = (args ?? {}) as { url?: unknown; query?: unknown; max?: unknown };
			if (op === "read") {
				const asked = String(a.url ?? "");
				// TASK-130: banned sites are refused, and API hosts wait for their rate limit (same limiter as the tools).
				await guardRead(asked);
				const page = await readPage(asked);
				const after = bannedSite(page.url);
				if (after) throw new Error(`The page moved to a site Rozi does not read. ${after}`);
				// TASK-128/129: the run's read list. A finding's quote counts only when it is on one of these pages.
				ledger.page(runId, asked, page);
				return page;
			}
			if (op === "submit_policy" || op === "submit_way") return submitFinding(runId, op, args, scope);
			if (op === "hn" || op === "github" || op === "pastes" || op === "submit_demand") return demandOp(runId, op, args, scope, by);
			if (op === "search") return webSearch().search(String(a.query ?? ""), Number(a.max ?? 5));
			throw new Error(`Unknown web action "${op}".`);
		},
		testTools: testHooksOn,
		// TASK-097: a desktop notification (type "work failed"), this log line, and the AI Providers page.
		onMoneyCap: (run, message) => {
			writeLog("agents", "warn", `run ${run.id} ${run.agent} stopped at the money cap: ${message}`);
			approvalHub.moneyCap(run, message);
		},
		onChange: (run) => {
			writeLog("agents", "info", `run ${run.id} ${run.agent}: ${run.status}${run.stopReason ? ` (${run.stopReason})` : ""} steps ${run.steps}`);
			// TASK-099: start, wait, cut off and end of each run (not each step) in the Activity Log.
			runRecorder().changed(run);
			approvalHub.runChanged(run);
			// The Agents and Budget page shows live runs and today's tokens (TASK-102).
			tellWindows();
		},
		onTool: (run, call) => runRecorder().tool(run, call),
	});
	return host;
}

let queue: RunQueue | null = null;
let agentAwake = false;

/** The app's run queue. It waits on plan and rate limits and asks before a paid key (queue.ts). */
export function runQueue(): RunQueue {
	queue ??= createRunQueue({
		host: agentHost(),
		probe: probeWith((task, paidFallback) => aiStore.resolveSlot(task.slot, task.data ?? "normal", { paidFallback })),
		onChange: (entries) => {
			// TASK-094: the PC stays awake while an agent run works, and may sleep again after it.
			const busy = entries.some((e) => e.state === "running");
			if (busy !== agentAwake) {
				agentAwake = busy;
				if (busy) keepAwake().acquire();
				else keepAwake().release();
			}
			tellWindows();
			approvalHub.changed();
		},
		onAsk: (e) => writeLog("agents", "info", `run for ${e.agent} waits for the owner's OK to use ${e.paidProvider}`),
	});
	return queue;
}

/** The queue if it was made, else null (the approval engine must not start one just to look). */
export const existingRunQueue = (): RunQueue | null => queue;

/**
 * "Stop all" (TASK-100), from the window or the tray. Takes every waiting run out of the queue first (so the
 * queue cannot start the next one), then stops every running run: its worker gets a short time to stop by
 * itself (shell commands are killed with their whole process tree), then it is killed. Items that wait for the
 * owner's answer stay: they cannot run without a yes.
 */

export function stopAllAgents(from: "window" | "tray"): { runs: number; queued: number } {
	const queued = queue?.stopAll() ?? 0;
	let runs = host?.stopAll().length ?? 0;
	// One-call agents (Idea Judge, Planner, job reader) stop too.
	runs += abortDirectCalls();
	// Every agent's browser closes too (the owner's own sign-in window stays).
	const browsers = closeAllBrowsers();
	writeLog("agents", "warn", `Stop all (${from}): ${runs} running run(s) stopped, ${queued} waiting run(s) taken out of the queue, ${browsers} browser(s) closed`);
	activity().add({ actor: "owner", kind: "stop_all", outcome: "stopped", summary: `Stop all: ${runs} running and ${queued} waiting run${runs + queued === 1 ? "" : "s"} stopped.`, detail: { runs, queued, from } });
	tellWindows();
	return { runs, queued };
}

/** On quit. Does nothing when no run was ever started. */
export function shutdownAgents(): void {
	queue?.stop();
	host?.shutdown();
	closeAllBrowsers();
}
