import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { app, BrowserWindow, dialog } from "electron";
import { AccountantOut, checkRows, gumroadCurrency, parseDay, type PastePlatform, sourceUrlProblem } from "@shared/earnings/earnings";
import { earningsChannels, earningsEvents } from "@shared/ipc/earnings";
import { activity } from "../activity";
import { ai } from "../ai";
import { extractJson } from "../ai/structured";
import { untrustedRules, wrapUntrusted } from "../agents/tools/untrusted";
import { db } from "../db/connection";
import { directAgentCall } from "../ideas/stopped";
import { handle } from "../ipc/register";
import { gumroadClient, listings } from "../listings";
import { scrubCustomerText } from "../privacy/pii";
import { exportCsv, summarize } from "@shared/earnings/summary";
import { type Period, readLedger, readWayTokens } from "./ledger";
import { createEarnings, type Earnings, EarningsError } from "./store";

/**
 * The Accountant (TASK-149). Records real earnings from platform data only and never invents income.
 * - Gumroad: plain code on its sales API (scope view_sales). Only the kept fields are stored; never the buyer's email.
 * - A pasted platform page: scrubbed first (emails, phones, CNIC, cards, IBANs), then one model call with no tools
 *   points at lines. Code reads every number from that exact line; any mismatch stores nothing. The owner confirms.
 * Order payments of Local Services stay in order_payments (Epic 10A adds them up from there, so nothing counts twice).
 */
const changed = () => {
	for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(earningsEvents.changed);
};
let store: Earnings | null = null;
export function earnings(): Earnings {
	store ??= createEarnings({ getDb: db, onChange: changed });
	return store;
}

const MAX_PAGES = 100;
const WAY_OF: Record<PastePlatform, string | null> = { freelancer: "freelancer", upwork: "upwork", fiverr: "fiverr", payoneer: null, bank: null, other: null };

export async function syncGumroad() {
	const g = gumroadClient();
	let added = 0;
	let updated = 0;
	let pages = 0;
	const skipped: string[] = [];
	const byProduct = new Map(listings().list().filter((l) => l.storeId).map((l) => [l.storeId!, l.id]));
	let key: string | undefined;
	do {
		const page = await g.listSales(key);
		pages++;
		for (const s of page.sales) {
			const currency = gumroadCurrency(s.currencySymbol);
			const flags = { refunded: s.refunded || s.partiallyRefunded, chargedback: s.chargedback || s.disputed };
			const old = earnings().bySource("gumroad_api", s.id);
			if (old) {
				if (earnings().setFlags(old.id, flags.refunded, flags.chargedback)) updated++;
				continue;
			}
			if (!currency) {
				skipped.push(`Sale ${s.id}: the currency mark "${s.currencySymbol ?? "none"}" is not one Rozi reads, so it was not recorded.`);
				continue;
			}
			if (s.priceCents === 0) continue; // a free download is not income
			const evidence = JSON.stringify({ id: s.id, created_at: s.createdAt, product_id: s.productId, product_name: s.productName, price: s.priceCents, gumroad_fee: s.feeCents, currency_symbol: s.currencySymbol, order_id: s.orderId, refunded: s.refunded, partially_refunded: s.partiallyRefunded, chargedback: s.chargedback, disputed: s.disputed });
			const row = earnings().add({
				sourceKind: "gumroad_api",
				sourceRef: s.id,
				sourceUrl: `https://api.gumroad.com/v2/sales/${encodeURIComponent(s.id)}`,
				platform: "gumroad",
				wayId: "gumroad",
				listingId: (s.productId && byProduct.get(s.productId)) || null,
				kind: "sale",
				amountMinor: s.priceCents,
				currency,
				feeMinor: s.feeCents,
				occurredOn: parseDay(s.createdAt),
				label: s.productName,
				evidence,
				...flags,
				readBy: "Gumroad API",
			});
			if (row) added++;
		}
		key = page.nextPageKey ?? undefined;
	} while (key && pages < MAX_PAGES);
	if (key) skipped.push(`Stopped after ${MAX_PAGES} pages (${MAX_PAGES * 10} sales). Sync again to read more.`);
	if (added || updated) earnings().changed();
	activity().add({ actor: "accountant", kind: "run", ref: "gumroad", outcome: "ok", summary: `Accountant: read ${pages} page(s) of Gumroad sales; ${added} new sale(s) recorded, ${updated} refund or dispute flag(s) changed.` });
	return { added, updated, pages, skipped: skipped.slice(0, 20) };
}

const SYSTEM = `You are Rozi's Accountant. The owner pasted the text of a page from a money platform. Rozi numbered its lines.
Point at each line that shows money: a payment for work credited to the owner (payment), a payout or withdrawal to a bank or
wallet (payout), a fee the platform took (fee), a refund (refund), or a store sale (sale). For each, copy the amount EXACTLY as it
is written on that line, with its currency mark, and the date and transaction id exactly as written, or null. Do not add up,
convert or fix any number. Leave out totals, balances and lines with no money. You have no tools. Return JSON only.`;

const slotName = () => {
	const s = ai().describeSlot("main");
	return `${s.providerName} (${s.modelId})`;
};

export async function readPaste(platform: PastePlatform, url: string, text: string) {
	const bad = sourceUrlProblem(url);
	if (bad) throw new EarningsError(bad);
	const scrub = await scrubCustomerText(text);
	const lines = scrub.text
		.split(/\r?\n/)
		.map((l) => l.replace(/\s+/g, " ").trim())
		.filter(Boolean)
		.slice(0, 400);
	if (!lines.length) throw new EarningsError("The paste has no text.");
	const code = randomBytes(9).toString("base64url");
	const numbered = lines.map((l, i) => `${i + 1}: ${l}`).join("\n");
	const r = await directAgentCall((signal) =>
		ai().generateChecked<ReturnType<typeof checkRows> & { ok: true }>(
			{
				system: `${SYSTEM}\n\n${untrustedRules(code)}`,
				prompt: `Platform: ${platform}\n\n${wrapUntrusted(numbered, `pasted ${platform} page`, code)}\n\nReturn JSON: {"rows": [{"line", "kind" (payment, payout, fee, refund or sale), "amountText", "dateText" or null, "refText" or null}]}. An empty list is fine.`,
				check: (reply) => {
					let o: AccountantOut;
					try {
						o = AccountantOut.parse(extractJson(reply.text));
					} catch (e) {
						return { ok: false, problems: [`Return JSON only: {"rows": [...]}. ${String((e as Error).message).slice(0, 300)}`] };
					}
					const c = checkRows(lines, o);
					return c.ok ? { ok: true, value: c } : { ok: false, problems: c.problems };
				},
				repair: (problems) => `Rozi checked your rows against the paste and found problems:\n${problems.map((x) => `- ${x}`).join("\n")}\nWrite the whole JSON again with these fixed.`,
				maxRepairs: 2,
				failure: (tries, problems) => `Nothing was stored: after ${tries} tries the rows still did not match the paste: ${problems.slice(0, 3).join(" ")}`,
			},
			{ slot: "main", purpose: "agent.accountant", abortSignal: signal },
		),
	);
	const by = slotName();
	let duplicates = 0;
	const proposed = [];
	for (const row of r.value.rows) {
		const ref = createHash("sha256").update(`${platform}\n${row.lineText}`).digest("hex");
		const e = earnings().add({
			sourceKind: "paste",
			sourceRef: ref,
			sourceUrl: url,
			platform,
			wayId: WAY_OF[platform],
			listingId: null,
			kind: row.kind,
			amountMinor: row.minor,
			currency: row.currency,
			feeMinor: null,
			occurredOn: row.day,
			label: row.ref,
			evidence: row.lineText,
			readBy: by,
		});
		if (e) proposed.push(e);
		else duplicates++;
	}
	earnings().changed();
	const hidden = Object.entries(scrub.found).map(([k, n]) => `${n} ${k}`).join(", ");
	activity().add({ actor: "accountant", kind: "run", ref: platform, platform, outcome: "ok", summary: `Accountant: read a pasted ${platform} page; ${proposed.length} row(s) wait for your yes${duplicates ? `, ${duplicates} already known` : ""}.${hidden ? ` Removed before reading: ${hidden}.` : ""}` });
	return { proposed, duplicates };
}

export function earningsSummary(p: Period) {
	return summarize(readLedger(db(), p), readWayTokens(db(), p), p);
}

/** Writes the income export where the owner chooses. The file name and folder come from the save window only. */
export async function exportIncome(p: Period, ask = dialog.showSaveDialog): Promise<{ path: string | null; lines: number }> {
	const lines = readLedger(db(), p);
	const name = `Rozi income ${p.from ?? "start"} to ${p.to ?? "today"}.csv`;
	const win = BrowserWindow.getFocusedWindow();
	const opts = { title: "Save the income export", defaultPath: join(app.getPath("documents"), name), filters: [{ name: "CSV (Excel)", extensions: ["csv"] }] };
	const r = await (win ? ask(win, opts) : ask(opts));
	if (r.canceled || !r.filePath) return { path: null, lines: lines.length };
	const path = /\.csv$/i.test(r.filePath) ? r.filePath : `${r.filePath}.csv`;
	// A byte order mark, so Excel reads Urdu and currency marks as UTF-8.
	writeFileSync(path, `\uFEFF${exportCsv(lines)}`, "utf8");
	activity().add({ actor: "owner", kind: "run", ref: "income-export", outcome: "ok", summary: `Saved the income export (${lines.length} line(s), ${p.from ?? "start"} to ${p.to ?? "today"}).` });
	return { path, lines: lines.length };
}

export function registerEarningsIpc(): void {
	handle(earningsChannels.summary, (p) => earningsSummary(p));
	handle(earningsChannels.export, (p) => exportIncome(p));
	handle(earningsChannels.list, () => ({ records: earnings().records(), proposed: earnings().proposed() }));
	handle(earningsChannels.gumroadSync, () => syncGumroad());
	handle(earningsChannels.paste, ({ platform, url, text }) => readPaste(platform, url, text));
	handle(earningsChannels.decide, ({ id, yes }) => {
		const e = earnings().decide(id, yes);
		activity().add({ actor: "owner", kind: "run", ref: id, platform: e.platform, outcome: "ok", summary: `${yes ? "Confirmed" : "Rejected"} a ${e.platform} ${e.kind} of ${(e.amountMinor / 100).toFixed(2)} ${e.currency}.` });
		return e;
	});
}
