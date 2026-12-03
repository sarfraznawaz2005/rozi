import { z } from "zod";
import { FreeItemOut, ListingOut } from "../listings/listing";
import { defineChannel, NoInput } from "./channels";

/**
 * Store listings (TASK-141, 142, 143). The Creator writes a listing for an approved plan. The Publisher makes an
 * UNPUBLISHED Gumroad draft through the API. Going live is an approval on the Approvals page; nothing else does it.
 */
export const FreeItemView = z.object({
	id: z.string(),
	body: FreeItemOut,
	/** Written by code: name, price, and the link only when the listing is live on Gumroad. */
	productLine: z.string(),
	link: z.string().nullable(),
	status: z.enum(["waiting", "shared", "cannot", "cancelled"]),
	note: z.string().nullable(),
	createdBy: z.string(),
	createdAt: z.string(),
	answeredAt: z.string().nullable(),
});
export type FreeItemView = z.infer<typeof FreeItemView>;

export const ListingView = z.object({
	id: z.string(),
	ideaId: z.string(),
	planId: z.string(),
	planVersion: z.number(),
	store: z.literal("gumroad"),
	body: ListingOut,
	/** Set by code from the approved plan. */
	priceCents: z.number(),
	status: z.enum(["draft", "pushed", "live"]),
	file: z.object({ name: z.string(), size: z.number(), sha256: z.string() }).nullable(),
	storeId: z.string().nullable(),
	storeUrl: z.string().nullable(),
	pushedAt: z.string().nullable(),
	approvedAt: z.string().nullable(),
	liveAt: z.string().nullable(),
	declinedAt: z.string().nullable(),
	lastError: z.string().nullable(),
	createdBy: z.string(),
	createdAt: z.string(),
	/** The newest free item for this listing (TASK-148). */
	freeItem: FreeItemView.nullable(),
});
export type ListingView = z.infer<typeof ListingView>;

const Id = z.object({ id: z.string().min(1).max(100) });

export const GumroadView = z.object({
	/** A token is saved; its value never leaves main. */
	hasToken: z.boolean(),
	/** The saved token could not be opened (Windows user changed): enter it again. */
	tokenLost: z.boolean(),
});
export type GumroadView = z.infer<typeof GumroadView>;

export const listingsChannels = {
	list: defineChannel("listings:list", NoInput, z.array(ListingView)),
	/** The Creator writes a listing for the idea's approved plan. */
	make: defineChannel("listings:make", z.object({ ideaId: z.string().min(1).max(100) }), ListingView),
	/** Main opens a file dialog; the page never sends a path. */
	pickFile: defineChannel("listings:file:pick", Id, ListingView),
	/** The Publisher makes an unpublished Gumroad draft. A failed Gumroad gate needs `confirm` (ask first). */
	push: defineChannel("listings:push", Id.extend({ confirm: z.boolean().default(false) }), ListingView),
	/** After a "no" on going live: ask again. */
	askAgain: defineChannel("listings:ask-again", Id, ListingView),
	/** TASK-148: the Creator writes a free item for this listing; code draws the picture. */
	freeMake: defineChannel("listings:free:make", Id, ListingView),
	/** The free item's picture as a data URL (by listing id). */
	freeImage: defineChannel("listings:free:image", Id, z.object({ dataUrl: z.string().nullable() })),
	/** Shows the picture in its folder (Windows Explorer). */
	freeShow: defineChannel("listings:free:show", Id, z.object({ ok: z.literal(true) })),
	gumroadGet: defineChannel("listings:gumroad:get", NoInput, GumroadView),
	/** An empty string removes the token. */
	gumroadSave: defineChannel("listings:gumroad:save", z.object({ token: z.string().max(4000) }), GumroadView),
};

export const listingsEvents = { changed: "listings:changed" } as const;
