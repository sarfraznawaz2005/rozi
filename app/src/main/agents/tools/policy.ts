import { defineTool, type ToolDef } from "./registry";
import { PolicySubmit, WaySubmit } from "@shared/ways/policy";
import type { WebCall } from "./web";

/**
 * Finding tools (TASK-128, TASK-129). The agent proposes; main checks each quote against the pages this run read
 * with web_read and stores only what it can find there. The way a Policy Checker run checks comes from the saved
 * task, never from this input. Main answers with what it stored and which quotes it did not use.
 */
export const POLICY_TOOLS = ["submit_policy", "submit_way"] as const;

export function policyTools(call: WebCall): ToolDef[] {
	return [
		defineTool({
			name: "submit_policy",
			description:
				"Policy Checker: sends what the site's own pages say about payout to the owner's country, the AI rule, the bot rule and costs. Each fact needs an exact quote from a page you read with web_read in this task. Facts without a quote that Rozi finds on that page become unknown.",
			input: PolicySubmit,
			approval: "none",
			artifact: true,
			timeoutMs: 30_000,
			handler: async (i) => call("submit_policy", i as unknown as Record<string, unknown>),
		}),
		defineTool({
			name: "submit_way",
			description:
				"Market Finder: sends one earning way with evidence. It needs exact quotes, from pages you read with web_read in this task, that show the site pays people in the owner's country and how it pays out. Rozi adds it to the list turned off; the owner decides.",
			input: WaySubmit,
			approval: "none",
			artifact: true,
			timeoutMs: 30_000,
			handler: async (i) => call("submit_way", i as unknown as Record<string, unknown>),
		}),
	] as ToolDef[];
}
