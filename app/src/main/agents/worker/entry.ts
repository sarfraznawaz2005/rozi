/**
 * Entry of the agent worker (Electron utilityProcess, ESM). One run per process.
 * Built as out/main/agent-worker.js (electron.vite.config.ts).
 */
import { startAiDevtools } from "@ai-devtools";
import type { FromWorker, ToWorker } from "./protocol";
import { serveWorker } from "./worker";

// Dev builds with ROZI_AI_DEVTOOLS=1 only (src/main/dev/ai-devtools-on.ts). Else a no-op.
void startAiDevtools().catch(() => {});

serveWorker({
	post: (msg: FromWorker) => process.parentPort.postMessage(msg),
	onMessage: (fn) => process.parentPort.on("message", (e) => fn(e.data as ToWorker)),
});
