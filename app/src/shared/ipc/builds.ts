import { z } from "zod";
import { BuildPath } from "../ideas/plan";
import { defineChannel, NoInput } from "./channels";

/**
 * Builds (Epic 8D). A build request (two approvals, Epic 7C) gets one output: files from the Builder (small apps)
 * or a build brief (big apps). Files stay in Rozi's projects folder. Rozi never runs them (PLAN section 8):
 * HTML is shown only as a picture from the locked page; other code is shown as text with the owner's commands.
 */
export const BuildFileView = z.object({ path: z.string(), size: z.number(), sha256: z.string() });

export const BuildOutputView = z.object({
	id: z.string(),
	kind: z.enum(["files", "brief"]),
	slug: z.string(),
	status: z.enum(["draft", "approved", "exported", "replaced"]),
	name: z.string(),
	summary: z.string(),
	files: z.array(BuildFileView),
	ownerSteps: z.array(z.object({ what: z.string(), command: z.string().nullable() })),
	/** Read from the files on disk when the list loads: the safety scan, and for a brief the Verifier check. */
	scan: z.array(z.string()),
	verify: z.array(z.string()),
	/** The files on disk differ from the stored list (the owner edited them). Approve again. */
	changedOnDisk: z.boolean(),
	approvedAt: z.string().nullable(),
	exportedAt: z.string().nullable(),
	zipName: z.string().nullable(),
	createdBy: z.string(),
	createdAt: z.string(),
});
export type BuildOutputView = z.infer<typeof BuildOutputView>;

export const BuildView = z.object({
	id: z.string(),
	ideaId: z.string(),
	title: z.string(),
	path: BuildPath,
	planVersion: z.number(),
	requestedAt: z.string(),
	output: BuildOutputView.nullable(),
});
export type BuildView = z.infer<typeof BuildView>;

const Id = z.object({ id: z.string().min(1).max(100) });
const FileRef = Id.extend({ path: z.string().min(1).max(200) });

export const buildsChannels = {
	list: defineChannel("builds:list", NoInput, z.array(BuildView)),
	/** Runs the Builder (path "builder") or the brief writer (path "brief") for this build request. */
	make: defineChannel("builds:make", Id, BuildView),
	/** The text of one file of the output, for reading. Never run, never shown as a web page. */
	file: defineChannel("builds:file", FileRef, z.object({ text: z.string(), cut: z.boolean() })),
	/** An HTML file of the output as a PNG from the locked page (JavaScript off, every request blocked). */
	preview: defineChannel("builds:preview", FileRef, z.object({ dataUrl: z.string(), fullHeight: z.number(), cut: z.boolean(), title: z.string() })),
	/** The owner approves this brief: code scans and checks the files on disk and stores their hash. */
	approve: defineChannel("builds:approve", Id, BuildView),
	/** Writes the zip. Only an approved brief whose files still match the approved hash. */
	export: defineChannel("builds:export", Id, BuildView),
	show: defineChannel("builds:show", Id, z.object({ ok: z.literal(true) })),
};

export const buildsEvents = { changed: "builds:changed" } as const;
