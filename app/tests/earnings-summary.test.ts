import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { readLedger, readWayTokens } from "../src/main/earnings/ledger";
import { createEarnings, type NewEarning } from "../src/main/earnings/store";
import { csvCell, exportCsv, netOf, pkDay, SERVICE_WAY, summarize, taxYear } from "../src/shared/earnings/summary";
import { SERVICES } from "../src/shared/ipc/orders";
import { SEED_WAYS } from "../src/shared/ways/seed";
import { tempDir } from "./helpers";

/** TASK-162 and TASK-163: totals per way from real records only, and an export that matches them. */
const dbs: Db[] = [];
afterEach(() => {
	for (const d of dbs.splice(0)) if (d.isOpen) d.close();
});
async function setup() {
	const d = openFile(join(tempDir(), "rozi.db"));
	dbs.push(d);
	await runMigrations(d, MIGRATIONS);
	let n = 0;
	const store = createEarnings({ getDb: () => d });
	const add = (e: Partial<NewEarning> & Pick<NewEarning, "kind" | "amountMinor">, yes = true) => {
		n++;
		const paste = e.sourceKind !== "gumroad_api";
		const row = store.add({ sourceKind: "paste", sourceRef: `ref-${n}`, sourceUrl: `https://example.com/t/${n}`, platform: "freelancer", wayId: "freelancer", listingId: null, currency: "USD", feeMinor: null, occurredOn: "2026-03-01", label: null, evidence: `line ${n}`, readBy: "test", ...e })!;
		if (paste && yes !== null) return store.decide(row.id, yes);
		return row;
	};
	const order = (service: string, payments: number[], cancel = false, name = "Ayesha Khan", paidAt = "2026-02-11T10:00:00.000Z") => {
		const id = `order-${++n}`;
		const at = "2026-02-10T09:00:00.000Z";
		d.prepare("INSERT INTO orders (id, customer_name, customer_contact, service, price_pkr, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, name, "0300-1112223", service, 100_000, at, at);
		for (const amt of payments) d.prepare("INSERT INTO order_payments (id, order_id, amount_pkr, method, paid_at, created_at, updated_at) VALUES (?, ?, ?, 'raast', ?, ?, ?)").run(`pay-${++n}`, id, amt, paidAt, at, at);
		if (cancel) d.prepare("UPDATE orders SET status = 'cancelled', cancelled_at = ? WHERE id = ?").run(at, id);
	};
	return { d, store, add, order };
}
const all = { from: null, to: null };

describe("earnings totals (TASK-162)", () => {
	it("counts each kind once by the written rules; currencies stay apart", async () => {
		const { d, add, order } = await setup();
		add({ sourceKind: "gumroad_api", platform: "gumroad", wayId: "gumroad", kind: "sale", amountMinor: 1000, feeMinor: 150 });
		add({ sourceKind: "gumroad_api", platform: "gumroad", wayId: "gumroad", kind: "sale", amountMinor: 500, refunded: true });
		add({ sourceKind: "gumroad_api", platform: "gumroad", wayId: "gumroad", kind: "sale", amountMinor: 700, chargedback: true });
		add({ kind: "payment", amountMinor: 2000 });
		add({ kind: "fee", amountMinor: 200 });
		add({ kind: "payout", amountMinor: 1500 });
		add({ kind: "refund", amountMinor: 300 });
		add({ platform: "bank", wayId: null, kind: "payment", amountMinor: 500_000, currency: "PKR" });
		add({ kind: "payment", amountMinor: 99_999 }, false); // rejected
		const proposed = createEarnings({ getDb: () => d }).add({ sourceKind: "paste", sourceRef: "wait", sourceUrl: "https://example.com/w", platform: "freelancer", wayId: "freelancer", listingId: null, kind: "payment", amountMinor: 88_888, currency: "USD", feeMinor: null, occurredOn: "2026-03-01", label: null, evidence: "x", readBy: "t" });
		expect(proposed?.status).toBe("proposed");
		order("cv", [2000]);
		order("cv", [1000], true);
		order("other", [500]);

		const lines = readLedger(d, all);
		const s = summarize(lines, [], all);
		const usd = s.currencies.find((c) => c.currency === "USD")!;
		const pkr = s.currencies.find((c) => c.currency === "PKR")!;
		// USD: sale 10.00 - fee 1.50 + payment 20.00 - fee 2.00 - refund 3.00 = 23.50. The payout is not income.
		expect(usd).toEqual({ currency: "USD", netMinor: 2350, payoutsMinor: 1500, notCountedMinor: 1200, notCountedLines: 2 });
		// PKR: the open cv order and the "Other" order (Rozi's own order records). The bank page (no way) and the
		// cancelled order are listed, not added.
		expect(pkr).toEqual({ currency: "PKR", netMinor: 250_000, payoutsMinor: 0, notCountedMinor: 500_000 + 100_000, notCountedLines: 2 });
		expect(s.ways.find((w) => w.wayId === "none")).toMatchObject({ wayName: "Other orders (no way)", netMinor: 50_000 });
		expect(s.ways.find((w) => w.wayId === "gumroad")).toMatchObject({ currency: "USD", earnedMinor: 1000, feesMinor: 150, netMinor: 850 });
		expect(s.ways.find((w) => w.wayId === "freelancer")).toMatchObject({ earnedMinor: 2000, feesMinor: 200, refundsMinor: 300, payoutsMinor: 1500, netMinor: 1500 });
		expect(s.ways.find((w) => w.wayId === "local-cv")).toMatchObject({ currency: "PKR", netMinor: 200_000 });
		expect(lines.some((l) => l.amountMinor === 99_999 || l.amountMinor === 88_888)).toBe(false);
		expect(lines.find((l) => l.note?.includes("cancelled"))?.counted).toBe("not-counted");
		// Every way total adds up to the currency total, from the lines.
		for (const c of s.currencies) expect(s.ways.filter((w) => w.currency === c.currency).reduce((n, w) => n + w.netMinor, 0)).toBe(c.netMinor);
	});

	it("reads every row (no page limit), and a period filters on the platform day or, without one, the recorded day", async () => {
		const { d, add } = await setup();
		for (let i = 0; i < 501; i++) add({ sourceKind: "gumroad_api", platform: "gumroad", wayId: "gumroad", kind: "sale", amountMinor: 100 });
		expect(summarize(readLedger(d, all), [], all).currencies[0]!.netMinor).toBe(50_100);
		add({ kind: "payment", amountMinor: 700, occurredOn: null });
		// Rozi records Pakistan days (UTC+5): between 00:00 and 05:00 in Lahore the UTC date is still yesterday.
		const today = pkDay(new Date().toISOString());
		const noDate = readLedger(d, all).find((l) => l.amountMinor === 700)!;
		expect(noDate).toMatchObject({ day: today, dayFrom: "recorded" });
		expect(readLedger(d, { from: "2026-03-01", to: "2026-03-01" })).toHaveLength(501);
		expect(taxYear(2026)).toEqual({ from: "2025-07-01", to: "2026-06-30" });
	});

	it("days are Pakistan days: 01:00 in Lahore on 1 July is in the new tax year", async () => {
		const { d, order } = await setup();
		order("cv", [1000], false, "A", "2026-06-30T20:00:00.000Z");
		const [line] = readLedger(d, all);
		expect(line!.day).toBe("2026-07-01");
		expect(readLedger(d, taxYear(2026))).toHaveLength(0);
		expect(readLedger(d, taxYear(2027))).toHaveLength(1);
	});

	it("tokens per way: from the run's way or the order tool's purpose, the rest is not tied to a way", async () => {
		const { d } = await setup();
		const at = "2026-03-02T00:00:00.000Z";
		d.prepare("INSERT INTO agent_runs (id, agent, slot, runner, status, task, state, created_at, updated_at) VALUES ('r1', 'creator', 'main', 'api', 'finished', ?, '{}', ?, ?)").run(JSON.stringify({ way: "gumroad" }), at, at);
		const use = (purpose: string, tokens: number, billing: string, cost: number | null, run: string | null) =>
			d.prepare("INSERT INTO ai_usage (id, provider_kind, provider_name, model, purpose, ok, input_tokens, output_tokens, cost_usd, billing, created_at, updated_at, run_id) VALUES (?, 'anthropic', 'p', 'm', ?, 1, ?, 0, ?, ?, ?, ?, ?)").run(`${purpose}-${tokens}`, purpose, tokens, cost, billing, at, at, run);
		use("agent.creator", 1000, "api", 0.01, "r1");
		use("cv.draft", 300, "subscription", null, null);
		use("sell.ask", 50, "api", 0.002, null);
		const t = readWayTokens(d, all);
		expect(t.find((x) => x.wayId === "gumroad")).toMatchObject({ tokens: 1000, apiCostUsd: 0.01 });
		expect(t.find((x) => x.wayId === "local-cv")).toMatchObject({ tokens: 300, subscriptionTokens: 300, apiCostUsd: 0 });
		expect(t.find((x) => x.wayId === null)).toMatchObject({ wayName: "Not tied to a way", tokens: 50 });
	});

	it("every order service belongs to a real way, or is Other", () => {
		const ids = new Set(SEED_WAYS.map((w) => w.id));
		for (const s of SERVICES) {
			const w = SERVICE_WAY[s.id];
			if (s.id === "other") expect(w).toBeNull();
			else expect(ids.has(w!), `${s.id} -> ${w}`).toBe(true);
		}
	});
});

describe("income export (TASK-163)", () => {
	it("the export's Net column adds up to the page totals per currency; no customer names; formulas are guarded", async () => {
		const { d, add, order } = await setup();
		add({ sourceKind: "gumroad_api", platform: "gumroad", wayId: "gumroad", kind: "sale", amountMinor: 1234, feeMinor: 99 });
		add({ kind: "fee", amountMinor: 50, sourceRef: "=HYPERLINK(\"http://x\")" });
		add({ kind: "payout", amountMinor: 900 });
		add({ platform: "bank", wayId: null, kind: "payment", amountMinor: 70_000, currency: "PKR" });
		order("translation", [3000], false, "Bilal Ahmed");
		const lines = readLedger(d, all);
		const csv = exportCsv(lines);
		const rows = csv.trim().split("\r\n").map((r) => r.match(/("([^"]|"")*"|[^,]*)(,|$)/g)!.map((c) => c.replace(/,$/, "").replace(/^"|"$/g, "").replace(/""/g, '"')));
		const head = rows[0]!;
		const net = head.indexOf("Net");
		const cur = head.indexOf("Currency");
		const sums = new Map<string, number>();
		for (const r of rows.slice(1)) sums.set(r[cur]!, (sums.get(r[cur]!) ?? 0) + Math.round(Number(r[net]) * 100));
		const s = summarize(lines, [], all);
		for (const c of s.currencies) expect(sums.get(c.currency), c.currency).toBe(c.netMinor);
		expect(rows.length - 1).toBe(lines.length);
		expect(csv).not.toMatch(/Bilal|Ahmed|0300/);
		expect(csv).toContain(`'=HYPERLINK`);
		expect(csvCell("-5.00")).toBe("-5.00");
		expect(csvCell("@cmd")).toBe("'@cmd");
		expect(lines.reduce((n, l) => n + netOf(l), 0)).toBe(1234 - 99 - 50 + 300_000);
		// The export code writes only where the save window says.
		const src = readFileSync(join(import.meta.dirname, "..", "src/main/earnings/index.ts"), "utf8");
		expect(src).toMatch(/r\.filePath/);
	});
});
