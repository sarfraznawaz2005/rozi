import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { FreeItemView, ListingView } from "@shared/ipc/listings";
import type { FreeItemOut, ListingOut } from "@shared/listings/listing";

/**
 * Listings in the database (migration 22). The triggers hold the rules even if this code is wrong:
 * a listing needs an approved plan; text and price are locked once the store has the draft; approved_at is set
 * only on a store draft; "live" needs approved_at.
 */
export class ListingError extends Error {}

type Row = Record<string, unknown>;
export interface PushedSnapshot {
	name: string;
	priceCents: number;
	fileCount: number;
}

export function createListings(deps: { getDb: () => DatabaseSync; now?: () => Date; onChange?: () => void }) {
	const d = deps.getDb;
	const now = () => (deps.now?.() ?? new Date()).toISOString();
	const changed = () => deps.onChange?.();

	const free = (r: Row): FreeItemView => ({
		id: String(r.id),
		body: JSON.parse(String(r.body)) as FreeItemOut,
		productLine: String(r.product_line),
		link: (r.link as string | null) ?? null,
		status: r.status as FreeItemView["status"],
		note: (r.note as string | null) ?? null,
		createdBy: String(r.created_by),
		createdAt: String(r.created_at),
		answeredAt: (r.answered_at as string | null) ?? null,
	});
	const freeOf = (listingId: string): FreeItemView | null => {
		const r = d().prepare("SELECT * FROM free_items WHERE listing_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(listingId) as Row | undefined;
		return r ? free(r) : null;
	};
	const view = (r: Row): ListingView => ({
		id: String(r.id),
		ideaId: String(r.idea_id),
		planId: String(r.plan_id),
		planVersion: Number(r.plan_version),
		store: "gumroad",
		body: JSON.parse(String(r.body)) as ListingOut,
		priceCents: Number(r.price_cents),
		status: r.status as ListingView["status"],
		file: r.file_name ? { name: String(r.file_name), size: Number(r.file_size), sha256: String(r.file_sha256) } : null,
		storeId: (r.store_id as string | null) ?? null,
		storeUrl: (r.store_url as string | null) ?? null,
		pushedAt: (r.pushed_at as string | null) ?? null,
		approvedAt: (r.approved_at as string | null) ?? null,
		liveAt: (r.live_at as string | null) ?? null,
		declinedAt: (r.declined_at as string | null) ?? null,
		lastError: (r.last_error as string | null) ?? null,
		createdBy: String(r.created_by),
		createdAt: String(r.created_at),
		freeItem: freeOf(String(r.id)),
	});
	const row = (id: string): Row => {
		const r = d().prepare("SELECT * FROM listings WHERE id = ?").get(id) as Row | undefined;
		if (!r) throw new ListingError("This listing is gone.");
		return r;
	};

	return {
		get: (id: string): ListingView => view(row(id)),
		/** Every listing, newest first. */
		list: (): ListingView[] => (d().prepare("SELECT * FROM listings ORDER BY created_at DESC, rowid DESC LIMIT 200").all() as Row[]).map(view),
		add(i: { ideaId: string; planId: string; planVersion: number; body: ListingOut; priceCents: number; by: string }): ListingView {
			const id = randomUUID();
			const t = now();
			d()
				.prepare("INSERT INTO listings (id, idea_id, plan_id, plan_version, body, price_cents, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
				.run(id, i.ideaId, i.planId, i.planVersion, JSON.stringify(i.body), i.priceCents, i.by, t, t);
			changed();
			return this.get(id);
		},
		setFile(id: string, f: { name: string; path: string; size: number; sha256: string }): ListingView {
			if (row(id).status !== "draft") throw new ListingError("The listing is already on the store. Make a new listing to change the file.");
			d().prepare("UPDATE listings SET file_name = ?, file_path = ?, file_size = ?, file_sha256 = ?, updated_at = ? WHERE id = ?").run(f.name, f.path, f.size, f.sha256, now(), id);
			changed();
			return this.get(id);
		},
		/** The store has an unpublished draft now. */
		markPushed(id: string, s: { storeId: string; storeUrl: string | null; snapshot: PushedSnapshot }): ListingView {
			d()
				.prepare("UPDATE listings SET status = 'pushed', store_id = ?, store_url = ?, pushed_snapshot = ?, pushed_at = ?, last_error = NULL, updated_at = ? WHERE id = ? AND status = 'draft'")
				.run(s.storeId, s.storeUrl, JSON.stringify(s.snapshot), now(), now(), id);
			changed();
			return this.get(id);
		},
		/** A product exists on the store (or may exist) but the listing is not a checked draft yet. Push is refused after this. */
		attachStore(id: string, storeId: string, storeUrl: string | null, error: string): void {
			d().prepare("UPDATE listings SET store_id = ?, store_url = ?, last_error = ?, updated_at = ? WHERE id = ? AND status = 'draft'").run(storeId, storeUrl, error, now(), id);
			changed();
		},
		filePath: (id: string): string | null => (row(id).file_path as string | null) ?? null,
		snapshot: (id: string): PushedSnapshot | null => {
			const s = row(id).pushed_snapshot;
			return s ? (JSON.parse(String(s)) as PushedSnapshot) : null;
		},
		setError(id: string, msg: string | null): void {
			d().prepare("UPDATE listings SET last_error = ?, updated_at = ? WHERE id = ?").run(msg, now(), id);
			changed();
		},
		/** Only the approval source calls this, with the owner's yes. */
		approve(id: string): void {
			d().prepare("UPDATE listings SET approved_at = ?, updated_at = ? WHERE id = ?").run(now(), now(), id);
		},
		clearApproval(id: string): void {
			d().prepare("UPDATE listings SET approved_at = NULL, updated_at = ? WHERE id = ? AND status = 'pushed'").run(now(), id);
		},
		markLive(id: string): ListingView {
			d().prepare("UPDATE listings SET status = 'live', live_at = ?, last_error = NULL, updated_at = ? WHERE id = ?").run(now(), now(), id);
			changed();
			return this.get(id);
		},
		decline(id: string): void {
			d().prepare("UPDATE listings SET declined_at = ?, updated_at = ? WHERE id = ? AND status = 'pushed'").run(now(), now(), id);
			changed();
		},
		askAgain(id: string): ListingView {
			d().prepare("UPDATE listings SET declined_at = NULL, last_error = NULL, updated_at = ? WHERE id = ? AND status = 'pushed'").run(now(), id);
			changed();
			return this.get(id);
		},
		/** A new free item; an older one still waiting is closed, so only one share card waits per listing. */
		addFreeItem(i: { id: string; listingId: string; body: FreeItemOut; productLine: string; link: string | null; imageName: string; by: string }): ListingView {
			const t = now();
			d().prepare("UPDATE free_items SET status = 'cancelled', answered_at = ? WHERE listing_id = ? AND status = 'waiting'").run(t, i.listingId);
			d()
				.prepare("INSERT INTO free_items (id, listing_id, body, product_line, link, image_name, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
				.run(i.id, i.listingId, JSON.stringify(i.body), i.productLine, i.link, i.imageName, i.by, t);
			changed();
			return this.get(i.listingId);
		},
		freeItem(id: string): (FreeItemView & { listingId: string; imageName: string }) | null {
			const r = d().prepare("SELECT * FROM free_items WHERE id = ?").get(id) as Row | undefined;
			return r ? { ...free(r), listingId: String(r.listing_id), imageName: String(r.image_name) } : null;
		},
		imageNameOf(listingId: string): string | null {
			const r = d().prepare("SELECT image_name FROM free_items WHERE listing_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(listingId) as Row | undefined;
			return r ? String(r.image_name) : null;
		},
		/** Free items that wait for the owner to share them. */
		freeWaiting: (): (FreeItemView & { listingId: string; listingName: string })[] =>
			(d().prepare("SELECT f.*, l.body AS listing_body FROM free_items f JOIN listings l ON l.id = f.listing_id WHERE f.status = 'waiting' ORDER BY f.created_at").all() as Row[]).map((r) => ({
				...free(r),
				listingId: String(r.listing_id),
				listingName: (JSON.parse(String(r.listing_body)) as ListingOut).name,
			})),
		answerFree(id: string, status: "shared" | "cannot" | "cancelled", note: string | null): void {
			const r = d().prepare("UPDATE free_items SET status = ?, note = ?, answered_at = ? WHERE id = ? AND status = 'waiting'").run(status, note, now(), id);
			if (Number(r.changes) !== 1) throw new ListingError("This free item no longer waits.");
			changed();
		},
		/** Store drafts that wait for the owner's go-live answer. */
		waitingForLive: (): ListingView[] =>
			(d().prepare("SELECT * FROM listings WHERE status = 'pushed' AND approved_at IS NULL AND declined_at IS NULL ORDER BY pushed_at").all() as Row[]).map(view),
	};
}
export type Listings = ReturnType<typeof createListings>;
