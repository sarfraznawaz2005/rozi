import { randomUUID } from "node:crypto";
import { app, BrowserWindow, nativeImage, powerMonitor } from "electron";
import { keepAwake } from "../schedule";
import { notifications } from "../approvals";
import { clickTrayItem, trayState } from "../app/tray";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentRun } from "@shared/models";
import { testHookChannels as ch, type RunView } from "@shared/ipc/test-hooks";
import { agentHost, runQueue } from "../agents";
import { aiStore } from "../ai";
import { db } from "../db/connection";
import { credentialStore } from "../broker";
import { TEST_SERVICE } from "../agents/tools/credential";
import { addDevSite, browser } from "../browser";
import { allowLocalOrigin, setTestTavilyUrl } from "../web";
import { setTestGoogle } from "../mail/gmail";
import { evidence, setTestSourceBases } from "../evidence";
import type { Snapshot } from "../evidence/store";
import { createBackup } from "../db/backup";
import { exportIncome } from "../earnings";
import { appFolders } from "../app/folders";
import { repos } from "../db/repos";
import { registerWorkKind, work } from "../work";
import type { WorkItem } from "@shared/models";
import { writeLog } from "../app/logger";
import { handle } from "./register";
import { createRenderer } from "../render/render";
import { scrubCustomerText } from "../privacy/pii";
import { SUBSCRIPTION_TRAINING_OFF_KEY } from "../ai/routing";
import { customerFiles } from "./orders";
import { writeFileSync } from "node:fs";
import { setListingFile, setTestGumroadBase } from "../listings";
import { setTestDialog, testDialogSeen } from "../sell";
import { addTestMail } from "../mail/inbox";

/** True only in a dev build started with ROZI_TEST_HOOKS=1. A packaged Rozi never has these channels. */
export const testHooksOn = () => !app.isPackaged && process.env["ROZI_TEST_HOOKS"] === "1";

const view = (r: AgentRun): RunView => ({
	id: r.id,
	status: r.status,
	stopReason: r.stopReason,
	steps: r.steps,
	usedTokens: r.usedTokens,
	text: r.text,
	error: r.error,
	workerPid: r.workerPid,
	workdir: r.workdir,
	starts: r.starts,
	runner: r.runner,
	live: agentHost().isLive(r.id),
});

const workView = (w: WorkItem) => ({ id: w.id, status: w.status, checks: w.checks.map((c) => ({ name: c.name, by: c.by, passed: c.passed, detail: c.detail, runId: c.runId })), doneAt: w.doneAt });

export function registerTestHooks(): void {
	if (!testHooksOn()) return;
	registerWorkKind({
		kind: "test.note",
		checks: [
			{ name: "long enough", by: "code", run: (p) => ({ pass: String((p as { text?: string }).text ?? "").length >= 20, detail: "The note must have at least 20 characters." }) },
			{ name: "verifier", by: "verifier", criteria: ["The note names at least one city in Pakistan.", "The note says what the shop sells."] },
		],
	});
	writeLog("app", "warn", "test hooks are on (dev build, ROZI_TEST_HOOKS=1)");
	const must = (id: string) => {
		const r = agentHost().get(id);
		if (!r) throw new Error(`Run not found: ${id}`);
		return r;
	};
	handle(ch.start, async (task) => ({ id: await agentHost().start(task) }));
	handle(ch.get, ({ id }) => view(must(id)));
	handle(ch.resume, async ({ id }) => {
		await agentHost().resume(id);
		return view(must(id));
	});
	handle(ch.wait, async ({ id }) => view(await agentHost().wait(id)));
	handle(ch.workCreate, ({ title, text, makerRunId }) => workView(work().create({ kind: "test.note", title, payload: { text }, makerRunId })));
	handle(ch.workClaim, async ({ id }) => workView(await work().claimDone(id)));
	handle(ch.workForceDone, ({ id }) => {
		try {
			repos.workItems.update(id, { status: "done" });
			return { refused: false, error: null };
		} catch (err) {
			return { refused: true, error: (err as Error).message };
		}
	});
	handle(ch.limitRecord, ({ providerId, message }) => {
		const p = aiStore.mustGet(providerId);
		const l = aiStore.limits.record({ id: p.id, name: p.name }, message);
		void runQueue().pump();
		return { until: l.until };
	});
	handle(ch.limitClear, ({ id }) => {
		aiStore.limits.clear(id);
		void runQueue().pump();
		return { ok: true as const };
	});
	handle(ch.usageAdd, ({ providerId, usd }) => {
		const p = aiStore.mustGet(providerId);
		aiStore.recordUsage({ providerId: p.id, providerKind: p.kind, providerName: p.name, model: p.defaultModel ?? "test", slot: "main", purpose: "test.money-cap", ok: true, error: null, costUsd: usd, billing: "api" });
		return { ok: true as const };
	});
	handle(ch.orderPutFile, ({ id, name, text }) => {
		writeFileSync(join(customerFiles().dirFor(id), name), text);
		return { ok: true as const };
	});
	handle(ch.orderAge, ({ id, days }) => {
		const o = repos.orders.get(id);
		if (!o) throw new Error("Order not found.");
		const at = new Date(Date.now() - days * 86_400_000).toISOString();
		repos.orders.update(id, o.cancelledAt ? { cancelledAt: at } : { deliveredAt: at });
		return { ok: true as const };
	});
	handle(ch.scrub, ({ text }) => scrubCustomerText(text));
	handle(ch.sellDialog, ({ answer }) => {
		setTestDialog(answer);
		return { ok: true as const };
	});
	handle(ch.sellDialogSeen, () => testDialogSeen());
	handle(ch.mailInsert, (m) => {
		const t = new Date().toISOString();
		db()
			.prepare("INSERT INTO mail_messages (id, thread_id, message_id, from_addr, from_name, subject, received_at, text, html, status, filter_reason, auto_reply, spf, dkim, dmarc, fetched_at) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, NULL, 'ok', NULL, 0, 'pass', 'pass', 'pass', ?)")
			.run(m.id, `t-${m.id}`, m.fromAddr.toLowerCase(), m.fromName, m.subject, t, m.text, t);
		return { ok: true as const };
	});
	handle(ch.mailDraft, ({ mailId, subject, body }) => {
		const t = new Date().toISOString();
		const replyId = randomUUID();
		db()
			.prepare("INSERT INTO mail_replies (id, mail_id, outcome, category, reasons, attack, subject, body, made_by, state, created_at, updated_at) VALUES (?, ?, 'draft', 'question', '[]', 0, ?, ?, 'Test draft', 'open', ?, ?)")
			.run(replyId, mailId, subject, body, t, t);
		return { replyId };
	});
	handle(ch.mailAdd, (m) => {
		addTestMail(m);
		return { ok: true as const };
	});
	handle(ch.trainingOff, ({ off }) => {
		repos.settings.set(SUBSCRIPTION_TRAINING_OFF_KEY, off);
		return { ok: true as const };
	});
	// TASK-068: the same engine as the app, with its own list of blocked requests.
	let blocked: string[] = [];
	const render = createRenderer({ fontsDir: join(app.getAppPath(), "fonts"), onBlocked: (url) => blocked.push(url) });
	handle(ch.render, async ({ format, scale, ...page }) => {
		blocked = [];
		const r = format === "pdf" ? await render.pdf(page) : await render.png(page, { scale });
		return { base64: r.bytes.toString("base64"), width: r.width, height: r.height, title: r.title, blocked };
	});
	handle(ch.pngDiff, ({ a, b, tolerance }) => {
		const ia = nativeImage.createFromBuffer(Buffer.from(a, "base64"));
		const ib = nativeImage.createFromBuffer(Buffer.from(b, "base64"));
		const sa = ia.getSize();
		const sb = ib.getSize();
		if (sa.width !== sb.width || sa.height !== sb.height) return { sameSize: false, width: sa.width, height: sa.height, diffPixels: -1, maxDelta: 255 };
		const pa = ia.toBitmap();
		const pb = ib.toBitmap();
		let diffPixels = 0;
		let maxDelta = 0;
		for (let i = 0; i < pa.length; i += 4) {
			const d = Math.max(Math.abs(pa[i]! - pb[i]!), Math.abs(pa[i + 1]! - pb[i + 1]!), Math.abs(pa[i + 2]! - pb[i + 2]!), Math.abs(pa[i + 3]! - pb[i + 3]!));
			if (d > maxDelta) maxDelta = d;
			if (d > tolerance) diffPixels++;
		}
		return { sameSize: true, width: sa.width, height: sa.height, diffPixels, maxDelta };
	});
	handle(ch.scheduleBackdate, ({ id, minutes }) => {
		const nextRunAt = new Date(Date.now() - minutes * 60_000).toISOString();
		repos.schedules.update(id, { nextRunAt });
		return { nextRunAt };
	});
	handle(ch.scheduleResume, () => {
		powerMonitor.emit("resume");
		return { ok: true as const };
	});
	handle(ch.windowShow, ({ show }) => {
		const all = BrowserWindow.getAllWindows();
		const w = all[0];
		if (w && show !== undefined) show ? w.show() : w.hide();
		return { visible: all.some((x) => x.isVisible()), windows: all.length };
	});
	handle(ch.scheduleAwake, () => ({ active: keepAwake().active(), count: keepAwake().count() }));
	handle(ch.notifySent, () => notifications().sent());
	handle(ch.notifyClick, ({ index }) => ({ clicked: notifications().click(index) }));
	handle(ch.trayState, () => trayState());
	handle(ch.trayClick, ({ id }) => ({ clicked: clickTrayItem(id) }));
	// TASK-114: the broker's one dev-only service. It sends the value as a header to a local test server only.
	let brokerUrl: string | null = null;
	credentialStore().register(TEST_SERVICE, async (values, input) => {
		if (!brokerUrl) throw new Error("No test server is set.");
		const key = Object.values(values)[0] ?? "";
		const r = await fetch(brokerUrl, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ message: (input as { message?: string }).message ?? "" }) });
		const text = await r.text();
		if (!r.ok) throw new Error(`The test server said ${r.status}: ${text}`);
		return text;
	});
	handle(ch.webAllowLocal, ({ origin }) => {
		allowLocalOrigin(origin);
		return { ok: true as const };
	});
	handle(ch.demandSeed, ({ title, sources }) => {
		const snaps = new Map<string, Snapshot>(sources.map((s, i) => [`seed:${i}`, { kind: s.kind, url: s.url, title: null, author: s.author, publishedAt: new Date(Date.now() - s.daysAgo * 86_400_000).toISOString(), text: s.text }]));
		const r = evidence().addDemand({ title, need: `${title}.`, who: "Test buyers", payHint: "yes", needsAiImages: false, evidence: [...snaps].map(([ref, s]) => ({ ref, quote: s.text.slice(0, 600) })) }, (ref) => snaps.get(ref) ?? null, null, "test hook");
		return { itemId: r.itemId };
	});
	handle(ch.demandBases, ({ hn, github }) => {
		setTestSourceBases({ hn, github });
		for (const o of [hn, github]) if (o) allowLocalOrigin(o);
		return { ok: true as const };
	});
	handle(ch.gumroadBase, ({ url }) => {
		setTestGumroadBase(url);
		return { ok: true as const };
	});
	handle(ch.listingFile, async ({ id, path }) => {
		await setListingFile(id, path);
		return { ok: true as const };
	});
	handle(ch.gmailFake, ({ base }) => {
		// The fake "browser" only ever opens the fake Google's own page; its answer sends it on to Rozi's loopback address.
		setTestGoogle(base, base ? async (url) => url.startsWith(`${base}/auth`) && (await fetch(url, { signal: AbortSignal.timeout(10_000) })).ok : null);
		return { ok: true as const };
	});
	handle(ch.webTavily, ({ url }) => {
		setTestTavilyUrl(url);
		return { ok: true as const };
	});
	handle(ch.browserSite, ({ origin }) => {
		addDevSite({ id: "test-site", name: "Test site", origin, hosts: [], signInUrl: `${origin}/login?owner=1`, checkUrl: `${origin}/account`, signedOutPath: "^/login", blockedPaths: ["^/danger-zone"], devOnly: true });
		return { ok: true as const };
	});
	handle(ch.browserCloseSignIn, ({ id }) => ({ closed: browser().closeSignInWindow(id) }));
	handle(ch.browserOpen, () => ({ ...browser().openCount(), profileRoot: appFolders().browser }));
	handle(ch.backupNow, async () => ({ path: (await createBackup(db(), appFolders().backups, "manual")).path }));
	handle(ch.earningsExport, async ({ from, to, path }) => {
		if (!resolve(path).toLowerCase().startsWith(resolve(tmpdir()).toLowerCase())) throw new Error("Test exports go to the temp folder only.");
		return exportIncome({ from, to }, (async () => ({ canceled: false, filePath: path })) as never);
	});
	handle(ch.brokerTarget, ({ url }) => {
		brokerUrl = url;
		return { ok: true as const };
	});
	handle(ch.waysBackdate, ({ id, days }) => {
		const t = new Date(Date.now() - days * 86_400_000).toISOString();
		db().prepare("UPDATE ways SET enabled_at = ?, rechecked_at = CASE WHEN rechecked_at IS NULL THEN NULL ELSE ? END, recheck_asked_at = NULL WHERE id = ?").run(t, t, id);
		return { ok: true as const };
	});
	handle(ch.waysPolicyAdd, ({ id, outcome, summary }) => {
		db()
			.prepare("INSERT INTO way_policy_checks (id, way_id, kind, country, run_id, found, evidence, changes, outcome, summary, checked_by, created_at) VALUES (?, ?, 'check', 'PK', NULL, ?, '[]', '[]', ?, ?, 'test hook', ?)")
			.run(randomUUID(), id, JSON.stringify({ paysCountry: "yes", aiRule: "unknown", botRule: "unknown", payoutMinimumUsd: null, payoutDaysWorst: null, upfrontCostUsd: null, notes: [] }), outcome, summary, new Date().toISOString());
		return { ok: true as const };
	});
	handle(ch.queueAdd, (task) => ({ id: runQueue().add(task) }));
	handle(ch.queueWait, async ({ id }) => {
		const r = await runQueue().wait(id);
		return r ? view(r) : null;
	});
	handle(ch.workMessagesOf, ({ id }) => {
		const r = must(id);
		return { prompt: (r.task as { prompt: string }).prompt, messages: (r.messages as unknown[]).length };
	});
}
