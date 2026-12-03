import { copyFileSync, existsSync, renameSync } from "node:fs";
import { newestGoodBackup } from "./backup";

export type Recovery = { restoredFrom: string | null; keptAs: string; message: string };

/**
 * Moves a damaged database aside (never deletes it) and restores the newest good backup, if any.
 * No Electron imports, so it can be unit tested.
 */
export function recoverDatabase(file: string, backupsDir: string, now = new Date()): Recovery {
	const stamp = now.toISOString().replace(/[:.]/g, "-");
	const keptAs = `${file}.corrupt-${stamp}`;
	for (const ext of ["", "-wal", "-shm"]) {
		if (existsSync(file + ext)) renameSync(file + ext, keptAs + ext);
	}
	const good = newestGoodBackup(backupsDir);
	if (good) {
		copyFileSync(good.path, file);
		return {
			restoredFrom: good.file,
			keptAs,
			message: `The database was damaged. It was restored from the backup made ${good.createdAt}. The damaged copy was kept next to it. Backups hold no API keys, tokens or credential forms: enter them again in Settings.`,
		};
	}
	return {
		restoredFrom: null,
		keptAs,
		message: "The database was damaged and no backup was found. A new, empty database was created. The damaged copy was kept.",
	};
}
