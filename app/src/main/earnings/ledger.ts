import type { DatabaseSync } from "node:sqlite";
import { countedOf, type LedgerLine, pkDay, PURPOSE_WAY, SERVICE_WAY, type WayTokens } from "@shared/earnings/summary";
import type { ServiceId } from "@shared/ipc/orders";
import { receiptNumber } from "../orders/receipts";

/**
 * The ledger (TASK-162, TASK-163): every recorded earnings row and every Local Services order payment, as lines with
 * the counting rules of `countedOf`. It reads all rows (no page limit). The Earnings page and the income export both
 * use it, with the same period. Customer names and contacts never leave this function: an order is its receipt number.
 */
export interface Period {
	from: string | null;
	to: string | null;
}
type Row = Record<string, unknown>;
const inPeriod = (day: string, p: Period) => (!p.from || day >= p.from) && (!p.to || day <= p.to);

function wayNames(d: DatabaseSync): Map<string, string> {
	return new Map((d.prepare("SELECT id, name FROM ways").all() as { id: string; name: string }[]).map((w) => [w.id, w.name]));
}

export function readLedger(d: DatabaseSync, p: Period): LedgerLine[] {
	const names = wayNames(d);
	const out: LedgerLine[] = [];
	for (const r of d.prepare("SELECT * FROM earnings WHERE status = 'recorded'").all() as Row[]) {
		const platformDay = (r.occurred_on as string | null) ?? null;
		const day = platformDay ? platformDay.slice(0, 10) : pkDay(String(r.created_at));
		if (!inPeriod(day, p)) continue;
		const wayId = (r.way_id as string | null) ?? null;
		const kind = r.kind as LedgerLine["kind"];
		const c = countedOf({ kind, wayId, refunded: Number(r.refunded) === 1, chargedback: Number(r.chargedback) === 1 });
		out.push({
			id: `earning:${String(r.id)}`,
			day,
			dayFrom: platformDay ? "platform" : "recorded",
			wayId,
			wayName: wayId ? (names.get(wayId) ?? wayId) : null,
			platform: String(r.platform),
			kind,
			counted: c.counted,
			note: c.note,
			amountMinor: Number(r.amount_minor),
			feeMinor: r.fee_minor === null || r.fee_minor === undefined ? 0 : Number(r.fee_minor),
			currency: String(r.currency),
			ref: String(r.source_ref),
			sourceUrl: String(r.source_url),
		});
	}
	const pays = d.prepare("SELECT p.id, p.amount_pkr, p.method, p.paid_at, o.id AS order_id, o.service, o.status, o.created_at AS order_created FROM order_payments p JOIN orders o ON o.id = p.order_id").all() as Row[];
	for (const r of pays) {
		const day = pkDay(String(r.paid_at));
		if (!inPeriod(day, p)) continue;
		const wayId = SERVICE_WAY[r.service as ServiceId] ?? null;
		const c = countedOf({ kind: "payment", wayId, cancelledOrder: r.status === "cancelled", fromOrder: true });
		out.push({
			id: `order-payment:${String(r.id)}`,
			day,
			dayFrom: "paid",
			wayId,
			wayName: wayId ? (names.get(wayId) ?? wayId) : "Other orders (no way)",
			platform: r.method === "raast" ? "Raast" : "Mobile wallet",
			kind: "payment",
			counted: c.counted,
			note: c.note,
			amountMinor: Number(r.amount_pkr) * 100,
			feeMinor: 0,
			currency: "PKR",
			ref: receiptNumber({ id: String(r.order_id), createdAt: String(r.order_created) }),
			sourceUrl: null,
		});
	}
	return out;
}

/**
 * Tokens per way, from the AI usage log (input plus output tokens, as on the Agents and Budget page). A call belongs to
 * a way when its agent run's task names the way, or when an order tool made it (PURPOSE_WAY). Every other call is
 * "Not tied to a way". Only API calls have a cost; subscription tokens are counted, not priced.
 */
export function readWayTokens(d: DatabaseSync, p: Period): WayTokens[] {
	const names = wayNames(d);
	const rows = d
		.prepare(
			`SELECT u.purpose, u.billing, u.created_at, (u.input_tokens + u.output_tokens) AS tokens, u.cost_usd,
				json_extract(r.task, '$.way') AS run_way
			FROM ai_usage u LEFT JOIN agent_runs r ON r.id = u.run_id`,
		)
		.all() as Row[];
	const by = new Map<string, WayTokens>();
	for (const r of rows) {
		if (!inPeriod(pkDay(String(r.created_at)), p)) continue;
		const runWay = typeof r.run_way === "string" && r.run_way ? r.run_way : null;
		const wayId = runWay ?? PURPOSE_WAY[String(r.purpose)] ?? null;
		const key = wayId ?? "";
		const t = by.get(key) ?? { wayId, wayName: wayId ? (names.get(wayId) ?? wayId) : "Not tied to a way", tokens: 0, calls: 0, apiCostUsd: 0, subscriptionTokens: 0 };
		by.set(key, t);
		const n = Number(r.tokens) || 0;
		t.tokens += n;
		t.calls++;
		if (r.billing === "api" && typeof r.cost_usd === "number") t.apiCostUsd += r.cost_usd;
		if (r.billing === "subscription") t.subscriptionTokens += n;
	}
	return [...by.values()];
}
