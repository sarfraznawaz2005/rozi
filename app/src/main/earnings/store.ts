import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { EarningView } from "@shared/ipc/earnings";
import type { EarningKind } from "@shared/earnings/earnings";

/** Earnings rows (migration 26). The triggers lock every amount and source; only flags and the owner's answer change. */
export class EarningsError extends Error {}
type Row = Record<string, unknown>;

export interface NewEarning {
	sourceKind: "gumroad_api" | "paste";
	sourceRef: string;
	sourceUrl: string;
	platform: string;
	wayId: string | null;
	listingId: string | null;
	kind: EarningKind;
	amountMinor: number;
	currency: string;
	feeMinor: number | null;
	occurredOn: string | null;
	label: string | null;
	evidence: string;
	refunded?: boolean;
	chargedback?: boolean;
	readBy: string;
}

export function createEarnings(deps: { getDb: () => DatabaseSync; now?: () => Date; onChange?: () => void }) {
	const d = deps.getDb;
	const now = () => (deps.now?.() ?? new Date()).toISOString();
	const view = (r: Row): EarningView => ({
		id: String(r.id),
		sourceKind: r.source_kind as EarningView["sourceKind"],
		sourceRef: String(r.source_ref),
		sourceUrl: String(r.source_url),
		platform: String(r.platform),
		wayId: (r.way_id as string | null) ?? null,
		listingId: (r.listing_id as string | null) ?? null,
		kind: r.kind as EarningKind,
		amountMinor: Number(r.amount_minor),
		currency: String(r.currency),
		feeMinor: r.fee_minor === null || r.fee_minor === undefined ? null : Number(r.fee_minor),
		occurredOn: (r.occurred_on as string | null) ?? null,
		label: (r.label as string | null) ?? null,
		evidence: String(r.evidence),
		refunded: Number(r.refunded) === 1,
		chargedback: Number(r.chargedback) === 1,
		status: r.status as EarningView["status"],
		readBy: String(r.read_by),
		createdAt: String(r.created_at),
		decidedAt: (r.decided_at as string | null) ?? null,
	});
	const byStatus = (s: string, limit: number) => (d().prepare("SELECT * FROM earnings WHERE status = ? ORDER BY COALESCE(occurred_on, created_at) DESC, rowid DESC LIMIT ?").all(s, limit) as Row[]).map(view);

	return {
		records: (limit = 500) => byStatus("recorded", limit),
		proposed: (limit = 200) => byStatus("proposed", limit),
		get(id: string): EarningView {
			const r = d().prepare("SELECT * FROM earnings WHERE id = ?").get(id) as Row | undefined;
			if (!r) throw new EarningsError("No such earnings row.");
			return view(r);
		},
		bySource(kind: string, ref: string): EarningView | null {
			const r = d().prepare("SELECT * FROM earnings WHERE source_kind = ? AND source_ref = ?").get(kind, ref) as Row | undefined;
			return r ? view(r) : null;
		},
		/** Inserts a new row. Returns null when the same source is already there (a second sync adds nothing). */
		add(e: NewEarning): EarningView | null {
			const id = randomUUID();
			const r = d()
				.prepare(
					"INSERT OR IGNORE INTO earnings (id, source_kind, source_ref, source_url, platform, way_id, listing_id, kind, amount_minor, currency, fee_minor, occurred_on, label, evidence, refunded, chargedback, status, read_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(id, e.sourceKind, e.sourceRef, e.sourceUrl, e.platform, e.wayId, e.listingId, e.kind, e.amountMinor, e.currency, e.feeMinor, e.occurredOn, e.label, e.evidence, e.refunded ? 1 : 0, e.chargedback ? 1 : 0, e.sourceKind === "gumroad_api" ? "recorded" : "proposed", e.readBy, now());
			return r.changes ? this.get(id) : null;
		},
		/** Refund and chargeback flags follow the platform. Returns true when a flag changed. */
		setFlags(id: string, refunded: boolean, chargedback: boolean): boolean {
			const r = d().prepare("UPDATE earnings SET refunded = ?, chargedback = ? WHERE id = ? AND (refunded <> ? OR chargedback <> ?)").run(refunded ? 1 : 0, chargedback ? 1 : 0, id, refunded ? 1 : 0, chargedback ? 1 : 0);
			return r.changes > 0;
		},
		decide(id: string, yes: boolean): EarningView {
			const r = d().prepare("UPDATE earnings SET status = ?, decided_at = ? WHERE id = ? AND status = 'proposed'").run(yes ? "recorded" : "rejected", now(), id);
			if (!r.changes) throw new EarningsError("This row was answered already.");
			deps.onChange?.();
			return this.get(id);
		},
		/** Recorded rows of a listing, for the Projects page. */
		countForListing: (listingId: string) => Number((d().prepare("SELECT COUNT(*) AS n FROM earnings WHERE listing_id = ? AND status = 'recorded'").get(listingId) as Row).n),
		changed: () => deps.onChange?.(),
	};
}
export type Earnings = ReturnType<typeof createEarnings>;
