import { app, BrowserWindow, net, Notification } from "electron";
import { readFile, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative } from "node:path";
import { approvalsChannels, approvalsEvents, type OwnerItem } from "@shared/ipc/approvals";
import { agentHost, existingRunQueue } from "../agents";
import type { RunTask } from "../agents/host";
import { aiStore } from "../ai";
import { isPaidKind } from "../ai/money-cap";
import { LimitPause } from "../ai/routing";
import { activity } from "../activity";
import { requestOpen, takeOpen } from "../app/open";
import { writeLog } from "../app/logger";
import { setTrayCount } from "../app/tray";
import { showWindow } from "../app/window";
import { repos } from "../db/repos";
import { handle } from "../ipc/register";
import { notifyDashboardChanged, registerDashboardSource } from "../ipc/dashboard";
import { createNotifier, silentToast, type Notifier, type Target } from "../notify/notify";
import { testHooksOn } from "../ipc/test-hooks";
import { credentialStore } from "../broker";
import { scheduler } from "../schedule";
import { getSettings } from "../settings/settings";
import { loginPref } from "../app/prefs";
import { createApprovals, type Approvals } from "./engine";
import { approvalHub } from "./hub";
import { listings, onListingsChanged, publisher } from "../listings";
import { dismissSellNeedsYou, isSellStoreRow, onSellChanged, sellDecline, sellGoLive, sellNeedsYou, sellWaitingForLive } from "../sell";
import { agentSource, browserSource, mailSource, paidKeySource, publishSource, resumeSource, scheduleSource, sellSource, shareSource, wayTestSource } from "./sources";
import { onSupportChanged, setReplyState, supportAgent } from "../support";
import { browser } from "../browser";
import { STOP_TEXT } from "@shared/browser/stops";
import { gateSettings, onWaysChanged, ways } from "../ways";

/**
 * The app's approval engine, notifications and tray badge (Epic 4B). Started once after the scheduler and
 * the agent host exist. The engine lists items from their sources; see engine.ts.
 */
let engine: Approvals | null = null;
let notifier: Notifier | null = null;

const appIcon = () => (app.isPackaged ? join(process.resourcesPath, "icon.png") : join(app.getAppPath(), "resources", "icon.png"));
const routeOf = (i: Pick<OwnerItem, "kind">) => (i.kind === "needs_you" ? "/needs-you" : "/approvals");

export function notifications(): Notifier {
	notifier ??= createNotifier({
		prefs: () => getSettings(repos, loginPref).notifications,
		supported: () => Notification.isSupported(),
		// Dev checks only (test hooks on): no real notification on the owner's desktop.
		make: (o) => (testHooksOn() && process.env["ROZI_TEST_TOASTS"] === "fake" ? silentToast() : new Notification({ title: o.title, body: o.body, icon: appIcon() })),
		open: (t: Target) => requestOpen(t, showWindow),
		log: (level, text) => writeLog("notify", level, text),
	});
	return notifier;
}

/** What going on with a cut-off run would use now: paid keys cost money (TASK-101: paid work never goes on alone). */
function costNote(run: { task: unknown }): string | null {
	const t = run.task as RunTask;
	try {
		const r = aiStore.resolveSlot(t.slot, t.data ?? "normal", { paidFallback: t.paidFallback === true });
		return isPaidKind(r.kind) ? `Going on uses the paid key "${r.provider.name}". It costs money; its daily money cap still applies.` : null;
	} catch (err) {
		return err instanceof LimitPause ? `The AI provider is at its limit now: ${err.message}` : null;
	}
}

export function approvals(): Approvals {
	engine ??= createApprovals({
		sources: [
			scheduleSource(scheduler()),
			agentSource({
				// TASK-218: a subscription run that waits live keeps status "running" with its pending card.
				waiting: () => [...repos.agentRuns.list({ where: { status: "needs_approval" }, orderBy: "updatedAt", desc: false }), ...repos.agentRuns.list({ where: { status: "running" }, orderBy: "updatedAt", desc: false }).filter((r) => Array.isArray(r.pending) && r.pending.length > 0)],
				resume: (id, answers) => agentHost().resume(id, answers),
				cancel: (id) => void agentHost().cancel(id),
				credentialFor: (requestId) => credentialStore().handleFor(requestId),
			}),
			paidKeySource(existingRunQueue),
			resumeSource({
				interrupted: () => repos.agentRuns.list({ where: { status: "interrupted" }, orderBy: "updatedAt", desc: false }),
				costNote,
				online: () => net.isOnline(),
				resume: (id) => agentHost().resume(id),
				cancel: (id, why) => void agentHost().cancel(id, why),
			}),
			wayTestSource({
				tasks: () => {
					const country = gateSettings().country;
					return ways()
						.testTasks()
						.flatMap((w) => {
							const c = w.countries.find((x) => x.country === country);
							return c && w.testRequestedAt ? [{ id: w.id, name: w.name, country: c.country, reason: c.reason, humanSteps: w.humanSteps, requestedAt: w.testRequestedAt }] : [];
						});
				},
				answer: (id, country, outcome, note) => void ways().answerTest(id, country, outcome, note),
				finished: (ref, outcome, detail) => void engine?.finished("way-test", ref, outcome, detail),
			}),
			browserSource({
				list: () => browser().handoffs().map((h) => ({ id: h.id, siteName: h.siteName, agent: h.agent, kind: h.kind, what: STOP_TEXT[h.kind], reason: h.reason, url: h.url, createdAt: h.createdAt })),
				answer: (id, action, note) => browser().answerHandoff(id, action, note),
			}),
			publishSource({
				list: () => [
					...listings()
						.waitingForLive()
						.map((l) => ({ id: l.id, name: l.body.name, priceCents: l.priceCents, fileName: l.file?.name ?? "?", fileSize: l.file?.size ?? 0, storeUrl: l.storeUrl, pushedAt: l.pushedAt ?? l.createdAt })),
					// Sell My App store drafts (TASK-181): the same yes, the same read-back before publishing.
					...sellWaitingForLive().map((s) => ({ id: s.id, name: s.name, priceCents: s.priceCents, fileName: s.fileName, fileSize: s.fileSize, storeUrl: s.storeUrl, pushedAt: s.pushedAt ?? s.createdAt })),
				],
				goLive: async (id) => (isSellStoreRow(id) ? sellGoLive(id) : void (await publisher().goLive(id))),
				decline: (id) => (isSellStoreRow(id) ? sellDecline(id) : listings().decline(id)),
				finished: (ref, outcome, detail) => void engine?.finished("publish", ref, outcome, detail),
			}),
			shareSource({
				list: () =>
					listings()
						.freeWaiting()
						.map((f) => ({ id: f.id, listingId: f.listingId, listingName: f.listingName, title: f.body.title, statusText: f.body.statusText, productLine: f.productLine, createdAt: f.createdAt })),
				answer: (id, status, note) => listings().answerFree(id, status, note),
				finished: (ref, outcome, detail) => void engine?.finished("share", ref, outcome, detail),
			}),
			mailSource({
				list: () => supportAgent().openElevated(),
				answer: (id, state) => setReplyState(id, state),
				finished: (ref, outcome, detail) => void engine?.finished("mail", ref, outcome, detail),
			}),
			sellSource({
				list: () => sellNeedsYou(),
				dismiss: (appId, hash) => dismissSellNeedsYou(appId, hash),
				finished: (ref, outcome, detail) => void engine?.finished("sell", ref, outcome, detail),
			}),
		],
		onChange: (c) => {
			const n = c.approvals + c.needsYou;
			const parts = [c.approvals ? `${c.approvals} approval${c.approvals > 1 ? "s" : ""}` : "", c.needsYou ? `${c.needsYou} Needs You` : ""].filter(Boolean);
			setTrayCount(n, `${parts.join(", ")} waiting`);
			for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(approvalsEvents.changed);
			notifyDashboardChanged();
		},
		onNew: (item) => {
			const type = item.kind === "needs_you" ? "humanAction" : "permission";
			const body = item.kind === "needs_you" ? `${item.summary} Open Rozi to see the steps.` : `${item.summary} Open Rozi to answer. Nothing runs without your yes.`;
			notifications().notify(type, item.title, body, { route: routeOf(item), focus: item.id });
		},
		log: (level, text) => writeLog("approvals", level, text),
	});
	return engine;
}

/** Wires the sources' change hooks to the engine and notifications. Call once, after startScheduler(). */
export function startApprovals(): void {
	const e = approvals();
	approvalHub.changed = () => void e.refresh();
	onWaysChanged(() => void e.refresh());
	onListingsChanged(() => void e.refresh());
	onSellChanged(() => void e.refresh());
	onSupportChanged(() => void e.refresh());
	approvalHub.slotFinished = (slot) => {
		e.finished("schedule", slot.id, slot.state === "done" ? "done" : "failed", slot.result);
		const ok = slot.state === "done";
		notifications().notify(ok ? "workDone" : "workFailed", ok ? `Done: ${slot.scheduleName}` : `Failed: ${slot.scheduleName}`, slot.result ?? "", { route: "/schedules", focus: slot.id });
	};
	approvalHub.runChanged = (run) => {
		e.refresh();
		// An answered run comes from a tool-call item ("agent") or from a "Go on?" item after a cut ("resume").
		if (run.status === "needs_approval" || run.status === "interrupted") {
			const why = run.status === "interrupted" ? "It was cut off again and asks before it goes on." : "It stopped again and waits for you.";
			e.finished("agent", run.id, "waiting", why) ?? e.finished("resume", run.id, "waiting", why);
			return;
		}
		if (run.status !== "finished") return;
		const outcome = run.stopReason === "done" ? "done" : run.stopReason === "aborted" ? "stopped" : "failed";
		const detail = outcome === "done" ? run.text : (run.error ?? run.stopReason);
		const a = e.finished("agent", run.id, outcome, detail) ?? e.finished("resume", run.id, outcome, detail);
		// Agent work the owner did not answer about is reported in the Activity Log (Epic 4C).
		if (!a || outcome === "stopped") return;
		const ok = outcome === "done";
		notifications().notify(ok ? "workDone" : "workFailed", `${ok ? "Done" : "Failed"}: ${run.agent}`, (ok ? run.text : run.error) ?? run.stopReason ?? "", { route: routeOf(a.item), focus: a.item.id });
	};
	approvalHub.moneyCap = (run, message) => notifications().notify("workFailed", "A paid key reached its daily money cap", `${run.agent} stopped. ${message}`, { route: "/providers", focus: null });
	registerDashboardSource("approvals", () => e.counts().approvals);
	registerDashboardSource("needsYou", () => e.counts().needsYou);
	// The first look: items from before this start are counted on the badge, not shown again as notifications.
	const first = e.refresh();
	if (first.length) writeLog("approvals", "info", `${first.length} item(s) still wait from before this start`);
}

const ANSWER_WORDS: Record<string, string> = { yes: "Yes", no: "No", done: "Done, continue", cannot: "Cannot do", cancel: "Cancel" };

/** The owner's answer, in the Activity Log (TASK-099). The note is not written: it can hold private text. */
export function logAnswer(item: Pick<OwnerItem, "source" | "ref" | "title">, action: string): void {
	const run = item.source === "agent" || item.source === "resume" ? repos.agentRuns.get(item.ref) : null;
	const t = (run?.task ?? {}) as { way?: string; platform?: string };
	activity().add({ actor: "owner", kind: "answer", runId: run?.id ?? null, ref: item.ref, way: t.way ?? null, platform: t.platform ?? null, summary: `Answered "${ANSWER_WORDS[action] ?? action}": ${item.title}`, detail: { source: item.source, action } });
}

/**
 * At start, after a power cut, a crash or a forced close (TASK-101): runs that were cut off ask before they go
 * on. The first look after a start does not notify, so this tells the owner once, even when Rozi starts hidden.
 */
export function tellCutOffRuns(n: number): void {
	if (!n) return;
	const first = approvals()
		.state()
		.waiting.find((i) => i.source === "resume" || i.source === "agent");
	activity().add({ actor: "rozi", kind: "recovery", outcome: "waiting", summary: `${n} run${n === 1 ? " was" : "s were"} cut off when Rozi last closed. Each asks before it goes on.`, detail: { runs: n } });
	notifications().notify("permission", `${n} agent run${n === 1 ? " was" : "s were"} cut off`, "Rozi closed before the work ended. Open Rozi to choose: go on from the last saved step, or end it. Nothing goes on by itself.", { route: first ? routeOf(first) : "/approvals", focus: first?.id ?? null });
}

/** A screenshot named on a Needs You card, read only from inside that run's work folder. */
async function screenshot(id: string, name: string): Promise<string | null> {
	const item = approvals()
		.state()
		.waiting.find((i) => i.id === id);
	if (!item?.card || item.source !== "agent" || !item.card.screenshots.includes(name)) return null;
	const run = repos.agentRuns.get(item.ref);
	if (!run?.workdir) return null;
	const mime = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" }[extname(name).toLowerCase()];
	if (!mime) return null;
	try {
		const root = await realpath(run.workdir);
		const file = await realpath(join(root, name));
		const rel = relative(root, file);
		if (rel.startsWith("..") || isAbsolute(rel)) return null;
		if ((await stat(file)).size > 3_000_000) return null;
		return `data:${mime};base64,${(await readFile(file)).toString("base64")}`;
	} catch {
		return null;
	}
}

export function registerApprovalsIpc(): void {
	handle(approvalsChannels.state, () => approvals().state());
	handle(approvalsChannels.decide, async ({ id, action, note }) => {
		const item = approvals()
			.state()
			.waiting.find((i) => i.id === id);
		await approvals().decide(id, action, note);
		if (item) logAnswer(item, action);
		return { ok: true as const };
	});
	handle(approvalsChannels.screenshot, async ({ id, name }) => ({ dataUrl: await screenshot(id, name) }));
	handle(approvalsChannels.takeOpen, () => takeOpen());
}
