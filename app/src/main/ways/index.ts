import { randomBytes } from "node:crypto";
import { BrowserWindow } from "electron";
import { waysChannels, waysEvents } from "@shared/ipc/ways";
import type { GateSettings, Way } from "@shared/ways/catalog";
import { RuleFacts } from "@shared/ways/recheck";
import { SEED_WAYS } from "@shared/ways/seed";
import { activity } from "../activity";
import { ai } from "../ai";
import { untrustedRules, wrapUntrusted } from "../agents/tools/untrusted";
import { writeLog } from "../app/logger";
import { db } from "../db/connection";
import { repos } from "../db/repos";
import { handle } from "../ipc/register";
import { getSetup } from "../setup/setup";
import { createWays, type Ways } from "./ways";

/** Earning ways catalog (Epic 5A) and the owner's controls (Epic 5B). The seed is added at start; the owner's changes are kept. */
let instance: Ways | null = null;
const listeners: (() => void)[] = [];
let dueTimer: NodeJS.Timeout | null = null;

export function ways(): Ways {
	instance ??= createWays({
		getDb: db,
		onChange: () => {
			for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(waysEvents.changed);
			for (const f of listeners) f();
		},
	});
	return instance;
}

/** Called when a way changes (the approval engine looks again for test tasks). */
export const onWaysChanged = (f: () => void) => void listeners.push(f);

export function gateSettings(): GateSettings {
	const s = getSetup(repos);
	return { country: s.country, payout: s.payout, aiImages: s.aiImages };
}

/** Adds the seed ways that are missing. A failure is logged and Rozi still starts (the catalog stays as it was). */
export function seedWays(): void {
	try {
		const n = ways().seed(SEED_WAYS);
		if (n) writeLog("ways", "info", `${n} earning way(s) added to the catalog`);
	} catch (err) {
		writeLog("ways", "error", "could not add the seed earning ways", err);
	}
}

const RECHECK_SYSTEM = `You read the rules of one earning website for Rozi, a desktop app. You have no tools.
The owner pasted text from the website. Read only what the text says. Do not guess and do not use what you know
about the site from before: anything the text does not say is "unknown" or null.
Fill the facts:
- paysCountry: does the site pay people who live in the country named in the task? yes, no or unknown.
- aiRule: may sellers or workers use AI-made work? allowed, disclose (allowed when disclosed), banned or unknown.
- botRule: may bots or automation use the site? allowed, banned or unknown.
- payoutMinimumUsd: the smallest payout, in US dollars, or null.
- payoutDaysWorst: the longest time from a sale to the money in the bank, in days (hold + payout cycle + bank), or null.
- upfrontCostUsd: money to pay before the first sale (fees, deposits, plans), in US dollars, or null. 0 if the text says it is free.
- notes: up to 10 short quotes or close words from the text that show each fact.`;

/** The reader for a recheck: the "main" AI slot, no tools, the pasted text marked as untrusted. */
export async function readRules(pasted: string, way: Way, country: string | null): Promise<{ facts: RuleFacts; by: string }> {
	const code = randomBytes(9).toString("base64url");
	const slot = ai().describeSlot("main");
	const r = await ai().generateStructured(
		{
			schema: RuleFacts,
			system: `${RECHECK_SYSTEM}\n\n${untrustedRules(code)}`,
			prompt: `Website: ${way.name}. Owner's country: ${country ?? "not set"}.\n\n${wrapUntrusted(pasted, `owner paste: ${way.name}`, code)}`,
		},
		{ slot: "main", purpose: `rule recheck: ${way.name}` },
	);
	return { facts: r.value, by: `${slot.providerName} (${slot.modelId})` };
}

/** Ways whose monthly recheck came due get one "Needs you" notification each, and an Activity row. */
function askDue(notify: (title: string, body: string, focus: string) => void): void {
	try {
		for (const w of ways().takeNewDue()) {
			notify(`Recheck the rules of ${w.name}`, "Rules change. Paste the site's current payout and AI rule text on the Earning Ways page.", w.id);
			activity().add({ actor: "rozi", kind: "way", way: w.id, summary: `Monthly rule recheck due: ${w.name}` });
		}
	} catch (err) {
		writeLog("ways", "error", "could not look for due rule rechecks", err);
	}
}

/** Starts the daily look for due rechecks (at start and every 6 hours). */
export function startWayRechecks(notify: (title: string, body: string, focus: string) => void): void {
	askDue(notify);
	dueTimer ??= setInterval(() => askDue(notify), 6 * 3_600_000);
	dueTimer.unref?.();
}

let alert: ((title: string, body: string, focus: string) => void) | null = null;

export function registerWaysIpc(notify?: (title: string, body: string, focus: string) => void): void {
	if (notify) alert = notify;
	const log = (w: Way, summary: string, outcome: "ok" | "failed" | null = "ok") => activity().add({ actor: "owner", kind: "way", way: w.id, outcome, summary });
	handle(waysChannels.list, () => ({ ways: ways().list(gateSettings()) }));
	handle(waysChannels.enable, ({ id, on }) => {
		const v = ways().setEnabled(id, on, gateSettings());
		log(v.way, `${on ? "Turned on" : "Turned off"}: ${v.way.name}`);
		return v;
	});
	handle(waysChannels.requestTest, ({ id }) => ways().requestTest(id, gateSettings()));
	handle(waysChannels.pause, ({ id, paused, reason }) => {
		const v = ways().setPaused(id, paused, reason ?? null, gateSettings());
		log(v.way, `${paused ? "Paused" : "Resumed"}: ${v.way.name}`);
		return v;
	});
	handle(waysChannels.retire, ({ id, retired, reason }) => {
		const v = ways().setRetired(id, retired, reason ?? null, gateSettings());
		log(v.way, `${retired ? "Retired" : "Brought back"}: ${v.way.name}`);
		return v;
	});
	handle(waysChannels.tick, ({ id, step, done }) => ways().tickStep(id, step, done, gateSettings()));
	handle(waysChannels.recheck, async ({ id, text }) => {
		const s = gateSettings();
		const r = await ways().recheck(id, text, s.country, (pasted, way) => readRules(pasted, way, s.country));
		const v = ways().view(id, s);
		if (r.outcome === "changed") {
			activity().add({ actor: "rozi", kind: "way", way: id, outcome: "failed", summary: `Rules changed: ${v.way.name}. It is paused. ${r.changes.map((c) => c.text).join(" ")}`.slice(0, 500) });
			alert?.(`Rules changed: ${v.way.name}`, `${r.changes.map((c) => c.text).join(" ")} Rozi paused it. Check it on the Earning Ways page.`, id);
		} else activity().add({ actor: "owner", kind: "way", way: id, outcome: "ok", summary: `Rules rechecked, no change: ${v.way.name}` });
		return { outcome: r.outcome, found: r.found, changes: r.changes, warnings: r.warnings, view: v };
	});
	handle(waysChannels.payoutLink, ({ id, url }) => {
		const v = ways().setPayoutLink(id, url, gateSettings());
		log(v.way, url ? `Payout page link saved: ${v.way.name}` : `Payout page link removed: ${v.way.name}`);
		return v;
	});
	handle(waysChannels.rechecks, ({ id }) => ways().rechecks(id));
	handle(waysChannels.policyCheck, async ({ id }) => {
		const { startPolicyCheck } = await import("./agents");
		return { queueId: await startPolicyCheck(id) };
	});
	handle(waysChannels.policyChecks, ({ id }) => ways().policyChecks(id));
}
