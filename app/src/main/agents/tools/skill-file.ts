import { z } from "zod";
import { SKILL_TOOL } from "../skills";
import { defineTool, type ToolDef } from "./registry";

/**
 * skill_file: reads one of the agent's own skills (TASK-063). Read only.
 * The worker has no skill files: `read` asks main, and main checks the run's agent (skills.ts),
 * so a model cannot reach another agent's skills or any other file.
 */
export function skillFileTool(read: (skill: string, file?: string) => Promise<string>): ToolDef {
	return defineTool({
		name: SKILL_TOOL,
		description: "Reads one of your skills. Give the skill name for its guide, or the skill name and a file path from its Files list.",
		input: z.object({
			skill: z.string().min(1).max(60),
			file: z.string().min(1).max(200).optional(),
		}),
		approval: "none",
		timeoutMs: 10_000,
		handler: async ({ skill, file }) => read(skill, file),
	});
}
