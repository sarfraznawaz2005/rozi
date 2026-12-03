/**
 * Keep the PC awake during a run (TASK-094, PLAN section 6). Uses Electron's powerSaveBlocker with
 * "prevent-app-suspension": the screen may still turn off, but Windows does not sleep while a run works.
 * Counted: each run acquires once and releases once (in a finally block). The blocker starts with the first
 * run and stops when the last run ends. Rozi never holds it when nothing runs. A sleeping PC runs nothing.
 */

export type Blocker = { start(type: "prevent-app-suspension"): number; stop(id: number): void; isStarted(id: number): boolean };

export function createKeepAwake(blocker: Blocker, log?: (text: string) => void) {
	let count = 0;
	let id: number | null = null;
	return {
		acquire(): void {
			count++;
			if (id === null) {
				id = blocker.start("prevent-app-suspension");
				log?.(`keep awake: on (blocker ${id})`);
			}
		},
		release(): void {
			if (count === 0) return;
			count--;
			if (count === 0 && id !== null) {
				blocker.stop(id);
				log?.(`keep awake: off (blocker ${id})`);
				id = null;
			}
		},
		/** On quit: stop at once, whatever still runs. */
		releaseAll(): void {
			count = 0;
			if (id !== null) {
				blocker.stop(id);
				log?.(`keep awake: off at quit (blocker ${id})`);
				id = null;
			}
		},
		active: (): boolean => id !== null && blocker.isStarted(id),
		count: (): number => count,
	};
}

export type KeepAwake = ReturnType<typeof createKeepAwake>;
