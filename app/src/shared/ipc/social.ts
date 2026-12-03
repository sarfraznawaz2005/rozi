import { z } from "zod";
import { defineChannel } from "./channels";

/**
 * Shop social posts with Urdu captions (TASK-081, PLAN ranked way 3 and "Posts and flyers").
 * The owner types the shop's details and one line per post idea, with the shop's price.
 * The AI writes the words on each post and the English and Urdu captions. Code lays out each post
 * from an HTML template with a Lucide icon and makes one PNG per post plus a captions text file.
 * No AI images. The owner sends the pack to the shop by hand.
 */

/** Icons the AI and the owner may pick (lucide-static names). */
export const POST_ICONS = [
	"shopping-bag",
	"tag",
	"percent",
	"badge-percent",
	"gift",
	"star",
	"sparkles",
	"megaphone",
	"store",
	"package",
	"truck",
	"clock",
	"map-pin",
	"phone",
	"heart",
	"shirt",
	"gem",
	"watch",
	"glasses",
	"scissors",
	"baby",
	"utensils",
	"coffee",
	"cake",
	"pizza",
	"sandwich",
	"ice-cream-cone",
	"smartphone",
	"laptop",
	"wrench",
	"car",
	"house",
	"sofa",
	"flower",
	"sun",
	"moon",
	"book-open",
	"graduation-cap",
	"stethoscope",
	"pill",
	"dumbbell",
] as const;
export const PostIcon = z.enum(POST_ICONS);
export type PostIcon = z.infer<typeof PostIcon>;

export const POST_SIZES = {
	square: { width: 1080, height: 1080, label: "Square 1080 x 1080 (Facebook, Instagram)" },
	portrait: { width: 1080, height: 1350, label: "Tall 1080 x 1350 (Instagram feed)" },
	status: { width: 1080, height: 1920, label: "Status 1080 x 1920 (WhatsApp, Stories)" },
} as const;
export const PostSize = z.enum(["square", "portrait", "status"]);
export type PostSize = z.infer<typeof PostSize>;

/** fresh: white and green. warm: cream and deep red. night: dark blue and gold. */
export const PostLook = z.enum(["fresh", "warm", "night"]);
export type PostLook = z.infer<typeof PostLook>;

export const MAX_POSTS = 12;

const Text = (max: number) => z.string().max(max).default("");

/** One post. topic and price come from the owner; the other text is the AI's draft, which the owner can edit. */
export const SocialPost = z.object({
	topic: z.string().trim().max(200).default(""),
	/** Whole rupees from the shop. null: the post shows no price. */
	price: z.number().int().min(1).max(10_000_000).nullable().default(null),
	icon: PostIcon.default("tag"),
	headline: Text(60),
	headlineUr: Text(60),
	line: Text(140),
	lineUr: Text(140),
	captionEn: Text(1200),
	captionUr: Text(1200),
	/** Without "#". Letters, digits and _ only. */
	hashtags: z.array(z.string().regex(/^[\p{L}\p{N}_]{1,40}$/u)).max(8).default([]),
});
export type SocialPost = z.infer<typeof SocialPost>;

export const SocialWork = z.object({
	shopName: Text(80),
	shopNameUr: Text(80),
	/** What the shop sells, in the owner's words. Sent to the AI. */
	sells: Text(300),
	area: Text(80),
	/** Shown at the bottom of each post by code. Never sent to the AI. */
	phone: Text(40),
	size: PostSize.default("square"),
	look: PostLook.default("fresh"),
	posts: z.array(SocialPost).max(MAX_POSTS).default([]),
});
export type SocialWork = z.infer<typeof SocialWork>;

export const SocialFile = z.object({ name: z.string(), kind: z.enum(["png", "txt"]), bytes: z.number().int(), madeAt: z.string() });
export type SocialFile = z.infer<typeof SocialFile>;

export const SocialView = z.object({
	orderId: z.string(),
	work: SocialWork,
	/** Make is refused while any is left. */
	blockers: z.array(z.string()),
	/** Things the owner reads before sending. */
	checks: z.array(z.string()),
	files: z.array(SocialFile),
	model: z.string().nullable(),
	madeAt: z.string().nullable(),
});
export type SocialView = z.infer<typeof SocialView>;

/** What the AI sends back: one entry per post, in the same order. */
export const AiPosts = z.object({
	posts: z.array(
		z.object({
			n: z.number().int().min(1),
			icon: PostIcon,
			headline: z.string().min(1).max(60),
			headlineUr: z.string().min(1).max(60),
			line: z.string().max(140),
			lineUr: z.string().max(140),
			captionEn: z.string().min(1).max(1200),
			captionUr: z.string().min(1).max(1200),
			hashtags: z.array(z.string().max(41)).max(8),
		}),
	),
});
export type AiPosts = z.infer<typeof AiPosts>;

const OrderId = z.object({ orderId: z.string().min(1) });

export const socialChannels = {
	get: defineChannel("social:get", OrderId, SocialView),
	save: defineChannel("social:save", z.object({ orderId: z.string().min(1), work: SocialWork }), SocialView),
	/** The AI writes the words and captions of every post. The topics and prices stay. */
	write: defineChannel("social:write", OrderId, SocialView),
	preview: defineChannel("social:preview", z.object({ orderId: z.string().min(1), index: z.number().int().min(0).max(MAX_POSTS - 1) }), z.object({ png: z.string(), width: z.number(), height: z.number() })),
	/** One PNG per post and "Captions - Shop.txt" in the order's folder. */
	make: defineChannel("social:make", OrderId, SocialView),
	open: defineChannel("social:open", z.object({ orderId: z.string().min(1), name: z.string().min(1).max(200) }), z.object({ ok: z.literal(true) })),
};

/** "Eid sale on lawn suits | 2,500" → topic and price. A line with no price after "|" has none. */
export function parseTopics(text: string): { topic: string; price: number | null }[] {
	const digits = (s: string) => s.replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0)).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
	return text
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean)
		.slice(0, MAX_POSTS)
		.map((l) => {
			const cut = l.lastIndexOf("|");
			if (cut < 0) return { topic: l.slice(0, 200), price: null };
			const n = Number(digits(l.slice(cut + 1)).replace(/rs\.?|pkr|روپے|\/-|,|\s/gi, ""));
			return { topic: l.slice(0, cut).trim().slice(0, 200), price: Number.isInteger(n) && n > 0 && n <= 10_000_000 ? n : null };
		});
}

export const topicsText = (posts: Pick<SocialPost, "topic" | "price">[]): string => posts.map((p) => (p.price ? `${p.topic} | ${p.price}` : p.topic)).join("\n");
