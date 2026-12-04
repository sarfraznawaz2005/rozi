import { z } from "zod";
import { defineChannel } from "./channels";

/**
 * Dev-only channels for the check scripts (scripts/verify-agent-worker.mjs).
 * Main registers them only in an unpackaged build started with ROZI_TEST_HOOKS=1.
 */
export const RunTaskInput = z.object({
	agent: z.string().min(1).max(60),
	title: z.string().max(200).optional(),
	way: z.string().max(80).optional(),
	platform: z.string().max(80).optional(),
	slot: z.enum(["main", "vision", "cheap"]),
	system: z.string().max(20_000),
	prompt: z.string().min(1).max(20_000),
	toolNames: z.array(z.string()).max(20),
	skills: z.array(z.string().min(1).max(60)).max(20).optional(),
	sites: z.array(z.string().min(1).max(40)).max(10).optional(),
	maxSteps: z.number().int().min(1).max(100),
	runTokens: z.number().int().min(1_000).max(10_000_000),
});

const RunView = z.object({
	id: z.string(),
	status: z.string(),
	stopReason: z.string().nullable(),
	steps: z.number(),
	usedTokens: z.number(),
	text: z.string().nullable(),
	error: z.string().nullable(),
	workerPid: z.number().nullable(),
	workdir: z.string().nullable(),
	starts: z.number(),
	runner: z.string(),
	live: z.boolean(),
});
export type RunView = z.infer<typeof RunView>;

const Id = z.object({ id: z.string().min(1) });

const WorkView = z.object({
	id: z.string(),
	status: z.string(),
	checks: z.array(z.object({ name: z.string(), by: z.string(), passed: z.boolean(), detail: z.string().nullable(), runId: z.string().nullable() })),
	doneAt: z.string().nullable(),
});
export type WorkView = z.infer<typeof WorkView>;

export const testHookChannels = {
	/** Epic 4A: moves a schedule's next slot into the past, as if the PC slept through it. */
	/** Epic 5B: moves a way's "turned on" and "last rechecked" days back, so its monthly recheck comes due. */
	/** TASK-114: the local test server the "test-echo" broker adapter sends to (dev check only). */
	/** TASK-117: the local test website (http://127.0.0.1 only) and the sign-in window's close button. */
	/** Epic 6C: the page reader may read this local origin; search goes to a local fake service (null: Tavily). */
	webAllowLocal: defineChannel("test:web:allowLocal", z.object({ origin: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/) }), z.object({ ok: z.literal(true) })),
	/** Epic 7B: local fake Hacker News and GitHub services (origins on 127.0.0.1 only). */
	/** Dev check (TASK-134): one demand item from given snapshots, through the real evidence store and its quote check. */
	demandSeed: defineChannel(
		"test:demand:seed",
		z.object({
			title: z.string().max(200),
			sources: z.array(z.object({ kind: z.enum(["hn", "github", "web"]), url: z.string().max(500), author: z.string().max(60).nullable(), daysAgo: z.number().min(0).max(400), text: z.string().max(2000) })).min(1).max(10),
		}),
		z.object({ itemId: z.string().nullable() }),
	),
	demandBases: defineChannel("test:demand:bases", z.object({ hn: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/).nullable(), github: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/).nullable() }), z.object({ ok: z.literal(true) })),
	gumroadBase: defineChannel("test:gumroad:base", z.object({ url: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+\/v2$/).nullable() }), z.object({ ok: z.literal(true) })),
	/** Sets a listing's product file from a path (the real app uses a Windows file dialog). */
	listingFile: defineChannel("test:listings:file", z.object({ id: z.string().min(1), path: z.string().min(3).max(500) }), z.object({ ok: z.literal(true) })),
	/** TASK-038: Gmail sign-in goes to a local fake Google; its "browser" is a plain fetch of the sign-in page (null: real Google). */
	gmailFake: defineChannel("test:gmail:fake", z.object({ base: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/).nullable() }), z.object({ ok: z.literal(true) })),
	webTavily: defineChannel("test:web:tavily", z.object({ url: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+\/[\w/-]*$/).nullable() }), z.object({ ok: z.literal(true) })),
	browserSite: defineChannel("test:browser:site", z.object({ origin: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/) }), z.object({ ok: z.literal(true) })),
	browserCloseSignIn: defineChannel("test:browser:closeSignIn", z.object({ id: z.string().min(1).max(40) }), z.object({ closed: z.boolean() })),
	browserOpen: defineChannel("test:browser:open", z.object({}).optional(), z.object({ sessions: z.number(), signIns: z.number(), profileRoot: z.string() })),
	/** TASK-157: sample mail for the Email Inbox page (no Gmail in tests). */
	/** TASK-154: a made-up mail that passed the checks, straight into the temp database (dev checks only). */
	mailInsert: defineChannel("test:mail:insert", z.object({ id: z.string().regex(/^[\w-]{1,40}$/), fromAddr: z.string().email(), fromName: z.string().max(100).nullable(), subject: z.string().max(300), text: z.string().max(20_000) }), z.object({ ok: z.literal(true) })),
	/** TASK-156: an open reply draft for a mail in the temp database (no AI in the check). It cannot send: only Approve and send does. */
	mailDraft: defineChannel("test:mail:draft", z.object({ mailId: z.string().regex(/^[\w-]{1,40}$/), subject: z.string().max(300), body: z.string().max(5000) }), z.object({ replyId: z.string() })),
	mailAdd: defineChannel("test:mail:add", z.object({ id: z.string().min(1).max(60), from: z.string().max(200), subject: z.string().max(300), receivedAt: z.string().max(40), text: z.string().max(100_000).nullable(), html: z.string().max(500_000).nullable() }), z.object({ ok: z.literal(true) })),
	/** TASK-125: a backup now (the check searches it for profile data). */
	backupNow: defineChannel("test:backup:now", z.object({}).optional(), z.object({ path: z.string() })),
	/** TASK-163: the income export without the save window (a script cannot click it). The path must be in the temp folder. */
	earningsExport: defineChannel("test:earnings:export", z.object({ from: z.string().nullable(), to: z.string().nullable(), path: z.string().min(1).max(500) }), z.object({ path: z.string().nullable(), lines: z.number() })),
	brokerTarget: defineChannel("test:broker:target", z.object({ url: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+\//) }), z.object({ ok: z.literal(true) })),
	waysBackdate: defineChannel("test:ways:backdate", z.object({ id: z.string().min(1), days: z.number().int().min(1).max(400) }), z.object({ ok: z.literal(true) })),
	/** Epic 8bB: a saved Policy Checker result (the real checker needs a model and web pages). */
	waysPolicyAdd: defineChannel("test:ways:policyAdd", z.object({ id: z.string().min(1), outcome: z.enum(["same", "changed", "blocked", "test-needed"]), summary: z.string().min(1).max(500) }), z.object({ ok: z.literal(true) })),
	scheduleBackdate: defineChannel("test:schedule:backdate", z.object({ id: z.string().min(1), minutes: z.number().int().min(1).max(100_000) }), z.object({ nextRunAt: z.string() })),
	/** Epic 4A: a simulated wake from sleep (powerMonitor "resume"). */
	scheduleResume: defineChannel("test:schedule:resume", z.object({}).optional(), z.object({ ok: z.literal(true) })),
	/** Epic 4A: hides or shows the main window, as the close button and the tray icon do. */
	windowShow: defineChannel("test:window:show", z.object({ show: z.boolean().optional() }), z.object({ visible: z.boolean(), windows: z.number() })),
	/** Epic 4A: is the keep-awake blocker on now? */
	scheduleAwake: defineChannel("test:schedule:awake", z.object({}).optional(), z.object({ active: z.boolean(), count: z.number() })),
	/** Epic 4B: notifications sent so far, and a click on one (the same "click" event Windows sends). */
	notifySent: defineChannel(
		"test:notify:sent",
		z.object({}).optional(),
		z.array(z.object({ type: z.string(), title: z.string(), body: z.string(), target: z.object({ route: z.string(), focus: z.string().nullable() }), at: z.string(), shown: z.boolean() })),
	),
	notifyClick: defineChannel("test:notify:click", z.object({ index: z.number().int().min(0) }), z.object({ clicked: z.boolean() })),
	trayClick: defineChannel("test:tray:click", z.object({ id: z.string().min(1).max(40) }), z.object({ clicked: z.boolean() })),
	trayState: defineChannel("test:tray:state", z.object({}).optional(), z.object({ count: z.number(), tooltip: z.string(), dot: z.boolean() })),
	start: defineChannel("test:agents:start", RunTaskInput, z.object({ id: z.string() })),
	get: defineChannel("test:agents:get", Id, RunView),
	resume: defineChannel("test:agents:resume", Id, RunView),
	wait: defineChannel("test:agents:wait", Id, RunView),
	/** Kind "test.note": one code check and one Verifier check (TASK-060). */
	workCreate: defineChannel("test:work:create", z.object({ title: z.string().min(1).max(200), text: z.string().max(5_000), makerRunId: z.string().nullable() }), WorkView),
	workClaim: defineChannel("test:work:claim", Id, WorkView),
	/** Tries to set "done" straight in the database, as buggy code would. Returns the database's answer. */
	workForceDone: defineChannel("test:work:forceDone", Id, z.object({ refused: z.boolean(), error: z.string().nullable() })),
	workMessagesOf: defineChannel("test:work:verifierPrompt", Id, z.object({ prompt: z.string(), messages: z.number() })),
	/** TASK-062: a simulated "limit reached" message on one provider, as if it had sent it. */
	limitRecord: defineChannel("test:limits:record", z.object({ providerId: z.string().min(1), message: z.string().min(1).max(500) }), z.object({ until: z.string() })),
	limitClear: defineChannel("test:limits:clear", Id, z.object({ ok: z.literal(true) })),
	/** TASK-070: a made-up paid call in the usage log, so a check can reach the money cap without real money. */
	usageAdd: defineChannel("test:usage:add", z.object({ providerId: z.string().min(1), usd: z.number().min(0).max(100) }), z.object({ ok: z.literal(true) })),
	/** TASK-071: a customer file in an order's folder, and an order that ended `days` ago. */
	orderPutFile: defineChannel("test:orders:putFile", z.object({ id: z.string().min(1), name: z.string().regex(/^[\w.-]{1,60}$/), text: z.string().max(10_000) }), z.object({ ok: z.literal(true) })),
	orderAge: defineChannel("test:orders:age", z.object({ id: z.string().min(1), days: z.number().int().min(0).max(400) }), z.object({ ok: z.literal(true) })),
	/** TASK-071: the customer-text filter, as AI calls use it. */
	scrub: defineChannel("test:privacy:scrub", z.object({ text: z.string().max(20_000) }), z.object({ text: z.string(), found: z.record(z.string(), z.number()) })),
	/** TASK-068: render a page with the app's render engine. Bytes come back as base64. */
	render: defineChannel(
		"test:render",
		z.object({
			format: z.enum(["pdf", "png"]),
			lang: z.enum(["en", "ur"]),
			title: z.string().max(200),
			body: z.string().max(200_000),
			css: z.string().max(50_000).optional(),
			size: z.discriminatedUnion("kind", [z.object({ kind: z.literal("a4") }), z.object({ kind: z.literal("px"), width: z.number().int().min(16).max(4000), height: z.number().int().min(16).max(4000) })]),
			lineHeight: z.number().min(1).max(3).optional(),
			scale: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
		}),
		z.object({ base64: z.string(), width: z.number(), height: z.number(), title: z.string(), blocked: z.array(z.string()) }),
	),
	/** TASK-068: pixel difference of two PNGs (reference image check). */
	pngDiff: defineChannel(
		"test:render:diff",
		z.object({ a: z.string(), b: z.string(), tolerance: z.number().int().min(0).max(255) }),
		z.object({ sameSize: z.boolean(), width: z.number(), height: z.number(), diffPixels: z.number(), maxDelta: z.number() }),
	),
	/** TASK-077: the owner turned off model training for the Claude subscription (it may then see customer text). */
	/** Sell My App: the next folder dialog answers with this path (null = Cancel). Playwright cannot click a native dialog. */
	sellDialog: defineChannel("test:sell:dialog", z.object({ answer: z.string().min(3).max(400).nullable() }), z.object({ ok: z.literal(true) })),
	sellDialogSeen: defineChannel("test:sell:dialogSeen", z.object({}).optional(), z.object({ opened: z.number(), defaultPath: z.string().nullable(), fsCalls: z.number() })),
	trainingOff: defineChannel("test:subscription:trainingOff", z.object({ off: z.boolean() }), z.object({ ok: z.literal(true) })),
	queueAdd: defineChannel("test:queue:add", RunTaskInput, z.object({ id: z.string() })),
	queueWait: defineChannel("test:queue:wait", Id, RunView.nullable()),
};
