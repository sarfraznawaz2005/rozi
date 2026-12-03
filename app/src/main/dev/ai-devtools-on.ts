import { registerTelemetry } from "ai";
import { DevToolsTelemetry } from "@ai-sdk/devtools";

/**
 * Dev only (TASK-064): the AI SDK DevTools viewer shows every AI SDK call (prompts, replies, tool calls).
 *
 * This file is in the build only when it was built with ROZI_AI_DEVTOOLS=1 (see electron.vite.config.ts):
 *   ROZI_AI_DEVTOOLS=1 npx electron-vite build
 *   npx @ai-sdk/devtools          (the viewer, http://localhost:4983)
 * Every other build, and every installer, gets ai-devtools-off.ts instead, so @ai-sdk/devtools
 * (a devDependency) is never in out/. Code that runs from app.asar (an installed app) never turns it on.
 *
 * Main calls it (AI SDK calls in main) and so does the agent worker (agent runs). The worker is a
 * utilityProcess without Electron's `app`, so the installed-app check reads this file's own path.
 *
 * DevTools saves the calls as plain text in .devtools/ in the working folder. Use it with test data only.
 * Calls through the Claude subscription do not use the AI SDK, so they do not show here.
 */
export async function startAiDevtools(): Promise<void> {
	if (/app\.asar/i.test(import.meta.url)) return;
	registerTelemetry(DevToolsTelemetry());
	console.log("[rozi] AI SDK DevTools is on. Run: npx @ai-sdk/devtools");
}
