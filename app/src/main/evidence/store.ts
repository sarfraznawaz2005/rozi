import { createHash, randomUUID } from "node:crypto";
import { scamCheck } from "@shared/scam/guard";
import {
	DemandItemView,
	MAX_SNAPSHOT,
	PasteView,
	quoteInSnapshot,
	type DemandSubmit,
	type EvidenceView,
	type PasteFrom,
	type SourceKind,
} from "@shared/evidence/evidence";
import type { Db } from "../db/connection";

/**
 * Evidence store (TASK-133). Sources are snapshots of the text an agent or the owner saw; quotes are checked against
 * them in code, so a made-up quote is rejected. Authors are kept only as a salted hash per source kind: Rozi can
 * count different authors without storing who they are.
 */

export class EvidenceError extends Error {}

/** One source as it was seen (a search hit, a page, a paste). */
export interface Snapshot {
	kind: SourceKind;
	url: string | null;
	title: string | null;
	/** The author's name or handle; stored only as a salted hash. */
	author: string | null;
	publishedAt: string | null;
	text: string;
}

export interface CiteResult {
	ref: string;
	quote: string;
	ok: boolean;
	why: string | null;
}

type Row = Record<string, unknown>;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export function createEvidence(deps: { getDb: () => Db; salt: () => string; now?: () => Date; onChange?: () => void }) {
	const now = () => deps.now?.() ?? new Date();
	const d = () => deps.getDb();
	const authorHash = (kind: SourceKind, author: string | null) => (author && author.trim() ? sha(`${deps.salt()}:${kind}:${author.trim().toLowerCase()}`).slice(0, 24) : null);

	/** Stores a snapshot once (same kind and text: the same row). Returns its id. */
	function addSource(s: Snapshot, runId: string | null, extra: { pasteFrom?: PasteFrom; warnings?: string[] } = {}): string {
		const text = s.text.slice(0, MAX_SNAPSHOT);
		if (!text.trim()) throw new EvidenceError("The source is empty.");
		const h = sha(text);
		const old = d().prepare("SELECT id FROM evidence_sources WHERE kind = ? AND snapshot_sha = ?").get(s.kind, h) as Row | undefined;
		if (old) return String(old.id);
		const id = randomUUID();
		d()
			.prepare(
				"INSERT INTO evidence_sources (id, kind, url, title, author_hash, published_at, captured_at, snapshot, snapshot_sha, paste_from, warnings, run_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(id, s.kind, s.url, s.title?.slice(0, 300) ?? null, authorHash(s.kind, s.author), s.publishedAt, now().toISOString(), text, h, extra.pasteFrom ?? null, JSON.stringify(extra.warnings ?? []), runId);
		return id;
	}

	const sourceRow = (id: string) => d().prepare("SELECT * FROM evidence_sources WHERE id = ?").get(id) as Row | undefined;

	/** Stores one quote from a stored source. A quote that is not in the snapshot is rejected (it throws). */
	function cite(sourceId: string, quote: string, itemId: string | null): string {
		const src = sourceRow(sourceId);
		if (!src) throw new EvidenceError("No such source.");
		const c = quoteInSnapshot(quote, String(src.snapshot));
		if (!c.ok) throw new EvidenceError(`The quote was rejected: ${c.why}`);
		const id = randomUUID();
		d().prepare("INSERT OR IGNORE INTO evidence (id, source_id, item_id, quote, created_at) VALUES (?, ?, ?, ?, ?)").run(id, sourceId, itemId, quote.trim(), now().toISOString());
		return id;
	}

	const toEvidence = (r: Row): EvidenceView => ({
		id: String(r.id),
		quote: String(r.quote),
		ok: true,
		kind: r.kind as SourceKind,
		url: (r.url as string | null) ?? null,
		title: (r.title as string | null) ?? null,
		authorHash: (r.author_hash as string | null) ?? null,
		publishedAt: (r.published_at as string | null) ?? null,
		capturedAt: String(r.captured_at),
	});

	const toPaste = (r: Row): PasteView =>
		PasteView.parse({ id: r.id, from: r.paste_from, url: r.url ?? null, text: r.snapshot, capturedAt: r.captured_at, warnings: JSON.parse(String(r.warnings)) });

	return {
		addSource,
		cite,
		authorHash,

		/**
		 * The owner's paste box (TASK-131). The text is data: it is stored as a source marked "owner paste", Scam Guard
		 * runs on it (its warnings are kept with it), and one evidence row quotes its start.
		 */
		addPaste(input: { text: string; from: PasteFrom; url: string | null }): { paste: PasteView; warnings: string[]; blocked: boolean } {
			const text = input.text.replace(/\r\n/g, "\n").trim();
			if (text.length < 40) throw new EvidenceError("Paste a whole post (40 characters at least).");
			if (text.length > MAX_SNAPSHOT) throw new EvidenceError(`The text is too long (${MAX_SNAPSHOT} characters at most). Paste one post at a time.`);
			if (input.url !== null && !/^https?:\/\/\S+$/.test(input.url)) throw new EvidenceError("The link must start with https://");
			const scam = scamCheck(text);
			const warnings = scam.hits.map((h) => `${h.blocks ? "Blocked" : "Warning"}: ${h.text}`);
			d().exec("BEGIN");
			let id: string;
			try {
				id = addSource({ kind: "owner_paste", url: input.url, title: null, author: null, publishedAt: null, text }, null, { pasteFrom: input.from, warnings });
				const first = text.slice(0, 600);
				// The paste itself is the evidence: its first words (cut at a space) are the stored quote.
				const quote = first.length < text.length && first.lastIndexOf(" ") > 40 ? first.slice(0, first.lastIndexOf(" ")) : first;
				cite(id, quote, null);
				d().exec("COMMIT");
			} catch (err) {
				d().exec("ROLLBACK");
				throw err;
			}
			deps.onChange?.();
			return { paste: toPaste(sourceRow(id)!), warnings, blocked: scam.blocked };
		},

		pastes(limit = 20): PasteView[] {
			return (d().prepare("SELECT * FROM evidence_sources WHERE kind = 'owner_paste' ORDER BY captured_at DESC, rowid DESC LIMIT ?").all(limit) as Row[]).map(toPaste);
		},

		removePaste(id: string): void {
			const r = sourceRow(id);
			if (!r || r.kind !== "owner_paste") throw new EvidenceError("No such paste.");
			// A paste that a demand item cites stays (the item's evidence needs it).
			if (d().prepare("SELECT 1 FROM evidence WHERE source_id = ? AND item_id IS NOT NULL").get(id)) throw new EvidenceError("A demand item cites this paste, so it stays.");
			d().prepare("DELETE FROM evidence_sources WHERE id = ?").run(id);
			deps.onChange?.();
		},

		/** Evidence rows of the owner's pastes (TASK-131: a paste becomes evidence marked owner paste). */
		pasteEvidence(id: string): EvidenceView[] {
			return (d().prepare("SELECT e.*, s.kind, s.url, s.title, s.author_hash, s.published_at, s.captured_at FROM evidence e JOIN evidence_sources s ON s.id = e.source_id WHERE s.id = ? AND s.kind = 'owner_paste'").all(id) as Row[]).map(toEvidence);
		},

		/**
		 * Demand Scout (TASK-132). Stores one demand item with its cited quotes. `resolve` finds the snapshot for each ref
		 * (from the run's own list); each quote is checked against it. An item needs at least one kept quote.
		 */
		addDemand(submit: DemandSubmit, resolve: (ref: string) => Snapshot | null, runId: string | null, by: string): { itemId: string | null; cites: CiteResult[] } {
			const checked = submit.evidence.map((e) => {
				const snap = resolve(e.ref);
				if (!snap) return { e, snap, ok: false, why: "That ref is not a hit, paste or page from this task." };
				const c = quoteInSnapshot(e.quote, snap.text);
				return { e, snap, ok: c.ok, why: c.why };
			});
			const cites: CiteResult[] = checked.map((c) => ({ ref: c.e.ref, quote: c.e.quote, ok: c.ok, why: c.why }));
			if (!checked.some((c) => c.ok)) return { itemId: null, cites };
			const itemId = randomUUID();
			d().exec("BEGIN");
			try {
				d()
					.prepare("INSERT INTO demand_items (id, title, need, who, pay_hint, run_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
					.run(itemId, submit.title, submit.need, submit.who, submit.payHint, runId, by, now().toISOString());
				for (const c of checked) if (c.ok && c.snap) cite(addSource(c.snap, runId), c.e.quote, itemId);
				d().exec("COMMIT");
			} catch (err) {
				d().exec("ROLLBACK");
				throw err;
			}
			deps.onChange?.();
			return { itemId, cites };
		},

		demandItems(limit = 50): DemandItemView[] {
			const items = d().prepare("SELECT * FROM demand_items ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit) as Row[];
			return items.map((it) => {
				const rows = d().prepare("SELECT e.*, s.kind, s.url, s.title, s.author_hash, s.published_at, s.captured_at FROM evidence e JOIN evidence_sources s ON s.id = e.source_id WHERE e.item_id = ? ORDER BY e.created_at").all(String(it.id)) as Row[];
				const ev = rows.map(toEvidence);
				const srcIds = rows.map((r) => String(r.source_id));
				return DemandItemView.parse({
					id: it.id,
					title: it.title,
					need: it.need,
					who: it.who,
					payHint: it.pay_hint,
					createdAt: it.created_at,
					by: it.created_by,
					// Authors: the salted hash when the source has one (HN, GitHub). A source with no author (a paste, a web page)
					// counts as one author, once, however many quotes come from it.
					authors: new Set(ev.map((e, i) => e.authorHash ?? `src:${srcIds[i]}`)).size,
					sources: new Set(ev.map((e) => e.kind)).size,
					evidence: ev,
				});
			});
		},
	};
}

export type Evidence = ReturnType<typeof createEvidence>;
