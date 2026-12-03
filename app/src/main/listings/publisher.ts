import { createHash } from "node:crypto";
import { descriptionHtml } from "@shared/listings/listing";
import type { ListingView } from "@shared/ipc/listings";
import { type Gumroad, type GumroadProduct, GumroadUnsure } from "./gumroad";
import { ListingError, type Listings } from "./store";

/**
 * The Publisher (TASK-143). Plain code with no model call: the Gumroad route is the REST API only, so there is
 * nothing for a model to decide. It does all it can (upload, unpublished draft, read back), then the owner decides.
 * - push: makes the store draft. Never goes live. Gumroad's read-back must equal the LISTING (name, price, one file),
 *   the same values the approval shows; otherwise the product stays unpublished and the owner is told.
 * - goLive: runs only from the owner's yes on the Approvals page. It reads the product again and compares it with
 *   the listing; any difference voids the yes.
 * - Once Gumroad gave a product id (or may have made one), the id is saved and push is refused for this listing,
 *   so a second click never makes a second product.
 */
export function createPublisher(deps: {
	listings: Listings;
	gumroad: () => Gumroad;
	readFile: (path: string) => Promise<Uint8Array>;
	log: (outcome: "ok" | "failed", ref: string, summary: string) => void;
	/** Null when the idea and the listing's plan are still approved; else why not. */
	stillApproved?: (id: string) => string | null;
}) {
	const L = deps.listings;
	const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
	/** What differs between Gumroad's product and the listing the owner saw. Empty: they match. */
	const diff = (l: ListingView, p: GumroadProduct): string[] => {
		const out: string[] = [];
		if (p.name !== l.body.name) out.push("name");
		if (p.priceCents !== l.priceCents) out.push(`price (Gumroad shows ${Number.isFinite(p.priceCents) ? `$${(p.priceCents / 100).toFixed(2)}` : "none"})`);
		if (p.fileCount !== null && p.fileCount !== 1) out.push(`files (Gumroad shows ${p.fileCount})`);
		return out;
	};
	const fail = (id: string, msg: string): never => {
		L.setError(id, msg);
		deps.log("failed", id, msg);
		throw new ListingError(msg);
	};

	return {
		async push(id: string): Promise<ListingView> {
			const l = L.get(id);
			if (l.status !== "draft") throw new ListingError("This listing is already on Gumroad.");
			if (l.storeId) throw new ListingError("Gumroad already has (or may have) a product from an earlier try. Look at your Gumroad products and delete it there, then write a new listing.");
			const why = deps.stillApproved?.(id);
			if (why) throw new ListingError(why);
			const path = L.filePath(id);
			if (!l.file || !path) throw new ListingError("Pick the product file first.");
			let bytes: Uint8Array;
			try {
				bytes = await deps.readFile(path);
			} catch {
				throw new ListingError("Rozi could not read the product file. Pick it again.");
			}
			if (sha(bytes) !== l.file.sha256) throw new ListingError("The product file changed since you picked it. Pick it again so you know what is uploaded.");
			const g = deps.gumroad();
			let fileUrl: string;
			let made: GumroadProduct;
			try {
				fileUrl = await g.uploadFile(bytes, l.file.name);
				made = await g.createDraft({ name: l.body.name, summary: l.body.summary, descriptionHtml: descriptionHtml(l.body), priceCents: l.priceCents, tags: l.body.tags, fileUrl, fileName: l.file.name });
			} catch (e) {
				const msg = e instanceof Error ? e.message : String(e);
				// A product may exist: block a second create for this listing.
				if (e instanceof GumroadUnsure) {
					L.attachStore(id, "unknown", null, msg);
					deps.log("failed", id, `Publisher: ${msg}`);
					throw new ListingError(msg);
				}
				return fail(id, `Publisher could not make the Gumroad draft: ${msg}`);
			}
			if (!made.id) {
				L.attachStore(id, "unknown", null, "Gumroad did not return a product id. A product may have been made: look in your Gumroad products.");
				return fail(id, "Gumroad did not return a product id. A product may have been made: look in your Gumroad products.");
			}
			// From here a product exists: save its id first.
			L.attachStore(id, made.id, made.url, "Checking the Gumroad draft.");
			try {
				// Read it back: only a plain "published: false" counts as a draft.
				let back = await g.getProduct(made.id);
				if (back.published !== false) {
					await g.disable(made.id);
					back = await g.getProduct(made.id);
					if (back.published !== false) return fail(id, `Gumroad may show "${l.body.name}" as live, and Rozi could not turn it off. Open your Gumroad products and unpublish it by hand.`);
					deps.log("failed", id, `Gumroad showed "${l.body.name}" as live after create. Rozi turned it off at once.`);
				}
				const d = diff(l, back);
				if (d.length) return fail(id, `Gumroad's draft differs from the listing (${d.join(", ")}). It stays unpublished. Delete it on Gumroad, then write a new listing.`);
				const out = L.markPushed(id, { storeId: made.id, storeUrl: back.url ?? made.url, snapshot: { name: back.name, priceCents: back.priceCents, fileCount: back.fileCount ?? 1 } });
				deps.log("ok", id, `Publisher: unpublished Gumroad draft "${l.body.name}" ($${(l.priceCents / 100).toFixed(2)}, file ${l.file.name}). Going live waits for your yes on Approvals.`);
				return out;
			} catch (e) {
				if (e instanceof ListingError) throw e;
				await g.disable(made.id).catch(() => undefined);
				return fail(id, `A product exists on Gumroad (id ${made.id}) but Rozi could not check it: ${e instanceof Error ? e.message : String(e)}. Rozi tried to keep it unpublished. Look at it on Gumroad.`);
			}
		},

		/** The owner said yes on the Approvals page. Nothing else calls this. */
		async goLive(id: string): Promise<ListingView> {
			const l = L.get(id);
			if (l.status !== "pushed" || !l.storeId) throw new ListingError("Only a Gumroad draft can go live.");
			const why = deps.stillApproved?.(id);
			if (why) return fail(id, `${why} Rozi did not publish it.`);
			L.approve(id);
			const g = deps.gumroad();
			const no = (msg: string): never => {
				L.clearApproval(id);
				return fail(id, msg);
			};
			try {
				const now = await g.getProduct(l.storeId);
				const d = diff(l, now);
				if (d.length) return no(`"${l.body.name}" on Gumroad differs from what you approved (${d.join(", ")}). Rozi did not publish it. Look at it on Gumroad first.`);
				await g.enable(l.storeId);
				const after = await g.getProduct(l.storeId);
				if (after.published !== true) return no(`Gumroad did not confirm that "${l.body.name}" is live. Look at it on Gumroad.`);
			} catch (e) {
				if (e instanceof ListingError) throw e;
				return no(`Going live failed: ${e instanceof Error ? e.message : String(e)}`);
			}
			const out = L.markLive(id);
			deps.log("ok", id, `Publisher: "${l.body.name}" is live on Gumroad after your yes.`);
			return out;
		},
	};
}
export type Publisher = ReturnType<typeof createPublisher>;
