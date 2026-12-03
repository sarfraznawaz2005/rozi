import { z } from "zod";
import { AppKind, Detection, Framework } from "../sell/apptype";
import { Area, Verdict } from "../sell/checklist";
import { defineChannel, NoInput } from "./channels";

/**
 * Sell My App intake (TASK-171..174, PLAN section 7b). The renderer never sends a folder path: the folder comes only
 * from the owner's pick in the folder dialog, and later calls name the app by its id.
 */
export const InspectorOut = z.object({
	name: z.string().trim().min(1).max(80),
	summary: z.string().trim().min(10).max(500).describe("What the app does, from its docs and manifests. No praise."),
	audience: z.string().trim().max(200).nullable(),
	features: z
		.array(z.object({ what: z.string().trim().min(3).max(200), files: z.array(z.string().min(1).max(300)).min(1).max(5) }))
		.min(1)
		.max(15)
		.describe("Only features shown by the files listed for each one."),
	gaps: z
		.array(z.object({ what: z.string().trim().min(3).max(250), file: z.string().max(300).nullable() }))
		.max(12)
		.describe("What looks missing or unclear for selling it. AI opinion."),
});
export type InspectorOut = z.infer<typeof InspectorOut>;

export const SellReport = InspectorOut.extend({
	/** Found by code, not by the AI. */
	facts: z.object({
		files: z.number(),
		sentFiles: z.array(z.string()),
		docs: z.array(z.string()),
		manifests: z.array(z.string()),
		version: z.string().nullable(),
		secretNames: z.array(z.string()),
		secretsRemoved: z.array(z.string()),
		truncated: z.boolean(),
	}),
});
export type SellReport = z.infer<typeof SellReport>;

export const SellAppView = z.object({
	id: z.string(),
	request: z.string(),
	guessedPath: z.string().nullable(),
	folder: z.string(),
	listing: z.object({ files: z.number(), secretNames: z.array(z.string()), skippedDirs: z.array(z.string()), links: z.array(z.string()), truncated: z.boolean() }),
	framework: Framework.nullable(),
	kind: AppKind.nullable(),
	detection: Detection,
	typeBy: z.enum(["code", "owner"]).nullable(),
	report: SellReport.nullable(),
	inspectedBy: z.string().nullable(),
	inspectedAt: z.string().nullable(),
	createdAt: z.string(),
	/** The last Re-check (computed by code). */
	check: z.object({ verdict: Verdict, areas: z.array(Area), hours: z.number(), checkedAt: z.string() }).nullable(),
	/** The exact build steps the owner runs (TASK-177). */
	build: z.object({ steps: z.array(z.string()), output: z.string() }).nullable(),
	demandLinked: z.array(z.string()),
	/** The last fix kit (TASK-178), written by code to Rozi's Projects folder. */
	kit: z
		.object({
			dir: z.string(),
			at: z.string(),
			files: z.array(z.object({ path: z.string(), kind: z.enum(["draft", "patch", "guide", "list"]), parts: z.array(z.string()) })),
			kept: z.array(z.string()),
			code: z.object({ route: z.enum(["patch", "brief"]).nullable(), parts: z.array(z.string()), hours: z.number() }),
			steps: z.array(z.object({ part: z.string(), text: z.string() })),
		})
		.nullable(),
	/** The last fix brief (TASK-187). */
	brief: z.object({ id: z.string(), dir: z.string(), status: z.enum(["draft", "approved", "exported", "replaced"]), gaps: z.array(z.string()), files: z.array(z.string()), zipName: z.string().nullable() }).nullable(),
	/** Store choice and the Gumroad draft (TASK-181). choice null: the owner must choose. */
	store: z.object({
		choice: z.enum(["gumroad-app", "gumroad-template", "hosted-own", "gumroad-source", "store-own"]).nullable(),
		options: z.array(z.enum(["gumroad-app", "gumroad-template", "hosted-own", "gumroad-source", "store-own"])),
		draft: z.object({ status: z.enum(["ready", "pushed", "live", "declined", "failed", "replaced"]), name: z.string(), priceCents: z.number(), fileName: z.string(), fileSize: z.number(), storeUrl: z.string().nullable(), error: z.string().nullable(), onGumroad: z.boolean() }).nullable(),
	}),
	/** The last marketing kit (TASK-180). */
	marketing: z
		.object({ id: z.string(), dir: z.string(), status: z.enum(["draft", "approved", "replaced"]), files: z.array(z.string()), writtenBy: z.string(), at: z.string(), name: z.string(), priceIdeas: z.array(z.object({ amountUsd: z.number(), why: z.string() })) })
		.nullable(),
});
export type SellAppView = z.infer<typeof SellAppView>;

export const sellChannels = {
	list: defineChannel("sell:list", NoInput, z.array(SellAppView)),
	/** The owner's typed request. AI reads it; code opens the folder dialog at the guessed path. Cancel reads nothing. */
	ask: defineChannel("sell:ask", z.object({ text: z.string().trim().min(3).max(1000) }), z.object({ guess: z.string().nullable(), app: SellAppView.nullable() })),
	setType: defineChannel("sell:setType", z.object({ id: z.string().min(1).max(100), framework: Framework }), SellAppView),
	inspect: defineChannel("sell:inspect", z.object({ id: z.string().min(1).max(100) }), SellAppView),
	/** Re-check: code reads the folder again and computes every area. */
	check: defineChannel("sell:check", z.object({ id: z.string().min(1).max(100) }), SellAppView),
	/** Fix kit: drafts and small patches in Rozi's Projects folder. The app folder is not changed. */
	fixKit: defineChannel("sell:fixKit", z.object({ id: z.string().min(1).max(100) }), SellAppView),
	/** Fix brief for big code gaps (TASK-187): made by code, approved by the owner, then exported as a zip. */
	briefMake: defineChannel("sell:brief:make", z.object({ id: z.string().min(1).max(100) }), SellAppView),
	briefApprove: defineChannel("sell:brief:approve", z.object({ id: z.string().min(1).max(100) }), SellAppView),
	briefExport: defineChannel("sell:brief:export", z.object({ id: z.string().min(1).max(100) }), SellAppView),
	/** The owner applied the brief: Re-check on the same folder, read only. */
	handBack: defineChannel("sell:brief:handBack", z.object({ id: z.string().min(1).max(100) }), SellAppView),
	/** Marketing kit (TASK-180): only for a Ready app; one Creator call, every claim checked by code. */
	marketingMake: defineChannel("sell:marketing:make", z.object({ id: z.string().min(1).max(100) }), SellAppView),
	marketingApprove: defineChannel("sell:marketing:approve", z.object({ id: z.string().min(1).max(100) }), SellAppView),
	/** Store draft (TASK-181). Choose: web and mobile only. Prepare: price + file dialog, nothing sent. Push: unpublished Gumroad draft. */
	storeChoose: defineChannel("sell:store:choose", z.object({ id: z.string().min(1).max(100), choice: z.enum(["gumroad-template", "hosted-own", "gumroad-source", "store-own"]) }), SellAppView),
	storePrepare: defineChannel("sell:store:prepare", z.object({ id: z.string().min(1).max(100), priceUsd: z.number().min(1).max(500) }), SellAppView),
	storePush: defineChannel("sell:store:push", z.object({ id: z.string().min(1).max(100) }), SellAppView),
	storeAskAgain: defineChannel("sell:store:askAgain", z.object({ id: z.string().min(1).max(100) }), SellAppView),
	storeForget: defineChannel("sell:store:forget", z.object({ id: z.string().min(1).max(100) }), SellAppView),
	/** The owner's answer to an owner part. The answer counts while the evidence shown is the same. */
	answer: defineChannel("sell:answer", z.object({ id: z.string().min(1).max(100), partId: z.string().min(1).max(60), value: z.string().min(1).max(60), hash: z.string().min(1).max(20) }), SellAppView),
	/** The owner picks the build output folder (folder dialog). Code lists its file names only. */
	buildFolder: defineChannel("sell:build:folder", z.object({ id: z.string().min(1).max(100) }), SellAppView),
	buildLog: defineChannel("sell:build:log", z.object({ id: z.string().min(1).max(100), text: z.string().min(10).max(500_000) }), SellAppView),
	testLog: defineChannel("sell:tests:log", z.object({ id: z.string().min(1).max(100), text: z.string().min(5).max(500_000) }), SellAppView),
	/** Evidence store sources with a link, for the Demand area. */
	demandOptions: defineChannel("sell:demand:options", NoInput, z.array(z.object({ id: z.string(), url: z.string(), title: z.string().nullable(), kind: z.string() }))),
	demandLink: defineChannel("sell:demand:link", z.object({ id: z.string().min(1).max(100), sourceIds: z.array(z.string().min(1).max(60)).max(20) }), SellAppView),
};
export const sellEvents = { changed: "sell:changed" } as const;
