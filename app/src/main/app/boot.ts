import { app } from "electron";
import { join } from "node:path";
import { createBackup, dailyBackupIfDue, removePartialCopies } from "../db/backup";
import { DbCorruptError, openDatabase } from "../db/connection";
import { runMigrations } from "../db/migrate";
import { MIGRATIONS } from "../db/migrations";
import { recoverDatabase } from "../db/recover";
import { repos } from "../db/repos";
import { createPathGuard, type PathGuard } from "../security/path-guard";
import { ensureFolders, folderLayout, setAppFolders, type Folders } from "./folders";
import { configureLogger, writeLog } from "./logger";

export type BootResult = { folders: Folders; recovered: string | null };

let guard: PathGuard | null = null;

/** Guard for every path that arrives over IPC. Roots are the app's own folders. */
export function pathGuard(): PathGuard {
	if (!guard) throw new Error("Path guard is not ready yet");
	return guard;
}

/** Folders, logger, database, migrations and backups. Runs before the window opens. */
export async function bootData(): Promise<BootResult> {
	const folders = ensureFolders(folderLayout(app.getPath("userData")));
	setAppFolders(folders);
	configureLogger(folders.logs);
	guard = createPathGuard([folders.projects, folders.cache]);

	const file = join(folders.data, "rozi.db");
	let recovered: string | null = null;
	let d;
	try {
		d = openDatabase(file);
	} catch (err) {
		if (!(err instanceof DbCorruptError)) throw err;
		writeLog("app", "error", "database failed its integrity check", err);
		const r = recoverDatabase(file, folders.backups);
		writeLog("app", "warn", r.restoredFrom ? `restored from ${r.restoredFrom}` : "no good backup, started empty");
		recovered = r.message;
		d = openDatabase(file);
	}

	const m = await runMigrations(d, MIGRATIONS, () => createBackup(d, folders.backups, "pre-migration"));
	if (m.applied.length) writeLog("app", "info", `schema v${m.from} -> v${m.to}: ${m.applied.join(", ")}`);

	// A backup on every app version change, then at most one a day.
	const last = repos.settings.get<string>("app.lastVersion");
	if (last && last !== app.getVersion()) await createBackup(d, folders.backups, "upgrade");
	if (last !== app.getVersion()) repos.settings.set("app.lastVersion", app.getVersion());
	removePartialCopies(folders.backups);
	await dailyBackupIfDue(d, folders.backups);

	writeLog("app", "info", `started v${app.getVersion()} (${app.isPackaged ? "release" : "dev"})`);
	return { folders, recovered };
}
