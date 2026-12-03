import { tool, type ToolApprovalStatus, type ToolSet } from "ai";
import { approvalFor, runTool, type ToolContext, type ToolDef } from "./registry";

type Approval = (input: unknown) => ToolApprovalStatus;

/**
 * Registry tools as AI SDK tools, for the ApiRunner (ToolLoopAgent).
 * Approval is decided per call (the shell setting and the run's taint can change during a run).
 * "user-approval" stops the run before the tool runs; it resumes with the owner's answer.
 * The AI SDK calls `execute` only after a yes or an automatic approval, so runTool is told it is approved.
 */
export function toAiSdkTools(defs: ToolDef[], ctx: ToolContext): { tools: ToolSet; toolApproval: Record<string, Approval> } {
	const tools: ToolSet = {};
	const toolApproval: Record<string, Approval> = {};
	for (const d of defs) {
		tools[d.name] = tool({
			description: d.description,
			inputSchema: d.input,
			execute: (input: unknown, opts?: { toolCallId?: string }) => {
				const note = opts?.toolCallId ? ctx.ownerNotes?.[opts.toolCallId] : undefined;
				return runTool(d, input, note ? { ...ctx, ownerNote: note } : ctx, { approved: true });
			},
		});
		toolApproval[d.name] = (input) => {
			const parsed = d.input.safeParse(input);
			// Bad input: let execute refuse it with a clear message; nothing runs.
			if (!parsed.success) return "approved";
			const a = approvalFor(d, parsed.data, ctx);
			if (a.need === "deny") return { type: "denied", reason: a.reason };
			return a.need === "owner" ? { type: "user-approval", reason: a.reason } : "approved";
		};
	}
	return { tools, toolApproval };
}
