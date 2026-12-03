import { z } from "zod";
import { ASK_OWNER_TOOL } from "@shared/ipc/approvals";
import { defineTool, type ToolDef } from "./registry";

/**
 * ask_owner (TASK-098): the agent stops and asks the owner to do one step only a person can do
 * (sign in, solve a check, upload a file, pay). The run pauses at its last checkpoint as "needs_approval";
 * the call's input is the Needs You card. The page answers:
 * - Done, continue: the call runs and tells the agent to check the step, then go on. Finished steps are not repeated.
 * - Cannot do: the call is refused with the owner's reason.
 * - Cancel: the run ends (host.cancel).
 * SubscriptionRunner (TASK-218): the call waits live in the host for up to OWNER_WAIT_MS; Done gives the note here.
 * After that time, or after a restart, the run stops as needs_approval and starts again from its task on Done.
 */
const Text = (max: number) => z.string().trim().min(1).max(max);

export const AskOwnerInput = z.object({
	goal: Text(300).describe("What you are trying to do, in one sentence."),
	done: z.array(Text(300)).max(20).describe("What you already did, one item per step."),
	links: z.array(z.url({ protocol: /^https?$/ }).max(500)).max(10).default([]).describe("Pages the owner needs (https links)."),
	screenshots: z.array(z.string().trim().regex(/^[\w\- .()]{1,120}\.(png|jpe?g|webp)$/i, "A file name in your work folder, like step-3.png.")).max(5).default([]).describe("Image files in your work folder that show where you stopped."),
	why: Text(500).describe("Why you stopped: what only the owner can do."),
	steps: z.array(Text(300)).min(1).max(10).describe("Exact steps for the owner, in order."),
});
export type AskOwnerInput = z.infer<typeof AskOwnerInput>;

export function askOwnerTool(): ToolDef<typeof AskOwnerInput> {
	return defineTool({
		name: ASK_OWNER_TOOL,
		description:
			"Stops and asks the owner to do a step only a person can do: sign in, solve a captcha or 2FA, ID or tax forms, bank or card pages, any payment, or a page you do not understand. Give the goal, what you did, why you stopped, and exact steps. When the owner is done you get their note: check the step really worked, then go on from where you stopped. Do not repeat steps you already finished.",
		input: AskOwnerInput,
		approval: "owner",
		timeoutMs: 5_000,
		handler: async (_input, ctx) => {
			const note = ctx.ownerNote?.trim();
			return `The owner pressed "Done, continue".${note ? ` The owner's note: ${note}` : ""} Check that the step really worked before you rely on it. Then go on from where you stopped; do not repeat finished steps.`;
		},
	});
}
