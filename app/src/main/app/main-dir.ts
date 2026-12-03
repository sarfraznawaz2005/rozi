import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The built main folder (out/main), where index.js, agent-worker.js and browser-host.js are (TASK-220).
 * The bundler may move any main module into out/main/chunks, so "the folder of this file" is not always out/main.
 * Pass the caller's import.meta.url.
 */
export function mainDir(moduleUrl: string): string {
	const here = fileURLToPath(new URL(".", moduleUrl)).replace(/[\\/]+$/, "");
	return basename(here) === "chunks" ? dirname(here) : here;
}
