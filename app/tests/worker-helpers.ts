import type { WorkerHandle } from "../src/main/agents/host";
import type { ToolDef } from "../src/main/agents/tools/registry";
import type { FromWorker, ToWorker } from "../src/main/agents/worker/protocol";
import { serveWorker } from "../src/main/agents/worker/worker";

/**
 * An in-process worker. Every message is copied with structuredClone, as across a real process line,
 * so anything that cannot cross it fails here too.
 */
export function inProcessWorkerWith(tools: () => ToolDef[] = () => []): WorkerHandle {
	let toHost: ((m: FromWorker) => void) | null = null;
	let toWorker: ((m: ToWorker) => void) | null = null;
	const exits: ((code: number) => void)[] = [];
	let dead = false;
	const early: FromWorker[] = [];
	serveWorker(
		{
			post: (m) => {
				if (dead) return;
				const copy = structuredClone(m);
				if (toHost) queueMicrotask(() => !dead && toHost!(copy));
				else early.push(copy);
			},
			onMessage: (fn) => (toWorker = fn),
		},
		{ extraTools: tools },
	);
	return {
		pid: 4242,
		post: (m) => !dead && queueMicrotask(() => !dead && toWorker!(structuredClone(m))),
		onMessage: (fn) => {
			toHost = fn;
			for (const m of early.splice(0)) queueMicrotask(() => fn(m));
		},
		onExit: (fn) => exits.push(fn),
		kill: () => {
			if (dead) return;
			dead = true;
			queueMicrotask(() => exits.forEach((f) => f(1)));
		},
	};
}

