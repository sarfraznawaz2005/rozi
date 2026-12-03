import { z } from "zod";
import { defineChannel, NoInput } from "./channels";

/**
 * Projects (TASK-150): each approved idea from plan to publish, read from the tables that already hold it.
 * No new state. Steps show what is done, what waits for whom, and every owner approval with its time.
 */
export const ProjectStep = z.object({
	key: z.string(),
	label: z.string(),
	state: z.enum(["done", "waiting-owner", "waiting-rozi", "not-yet", "skipped"]),
	at: z.string().nullable(),
	detail: z.string().nullable(),
});
export const ProjectApproval = z.object({ what: z.string(), at: z.string(), note: z.string().nullable() });
export const ProjectView = z.object({
	ideaId: z.string(),
	title: z.string(),
	way: z.string().nullable(),
	path: z.enum(["builder", "brief"]).nullable(),
	buildId: z.string().nullable(),
	steps: z.array(ProjectStep),
	approvals: z.array(ProjectApproval),
	/** Activity Log rows for this idea, its build and its listing, newest first. */
	history: z.array(z.object({ at: z.string(), actor: z.string(), summary: z.string() })),
	earnings: z.object({ recorded: z.number() }),
});
export type ProjectView = z.infer<typeof ProjectView>;

export const projectsChannels = { list: defineChannel("projects:list", NoInput, z.array(ProjectView)) };
