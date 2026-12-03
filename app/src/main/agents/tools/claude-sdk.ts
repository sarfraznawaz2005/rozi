import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { OWNER_WAIT_MS, runTool, type ToolContext, type ToolDef } from "./registry";

/** The in-process MCP server name. Claude Code sees the tools as mcp__app__<name>. */
export const MCP_SERVER_NAME = "app";
export const ALLOWED_TOOLS = [`mcp__${MCP_SERVER_NAME}__*`] as const;
export const mcpToolName = (name: string) => `mcp__${MCP_SERVER_NAME}__${name}`;

/**
 * Registry tools as an in-process MCP server, for the SubscriptionRunner (Claude Agent SDK).
 * Claude Code runs with permissionMode "dontAsk", so it cannot ask the owner itself:
 * owner-approval tools ask through ctx.approve inside runTool, and without a yes they do not run.
 */
export function toClaudeMcpServer(defs: ToolDef[], ctx: ToolContext): McpSdkServerConfigWithInstance {
	return createSdkMcpServer({
		name: MCP_SERVER_NAME,
		version: "1.0.0",
		// A call that waits for the owner (TASK-218) may take up to OWNER_WAIT_MS; each handler keeps its own limit.
		timeout: OWNER_WAIT_MS + 60_000,
		tools: defs.map((d) =>
			tool(d.name, d.description, d.input.shape, async (args) => {
				const r = await runTool(d, args, ctx);
				return r.ok
					? { content: [{ type: "text" as const, text: JSON.stringify(r.result) }] }
					: { content: [{ type: "text" as const, text: r.error }], isError: true };
			}),
		),
	});
}
