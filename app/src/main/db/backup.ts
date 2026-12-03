import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { backup as sqliteBackup, DatabaseSync } from "node:sqlite";
import type { Db } from "./connection";

export type BackupReason = "pre-migration" | "upgrade" | "daily" | "manual" | "pre-restore" | "scheduled";
export type BackupInfo = { file: string; path: string; bytes: number; createdAt: string; reason: string };

export const KEEP_BACKUPS = 7;
const FILE_RE = /^rozi-(\d{4}-\d{2}-\d{2}T[\d-]+Z)-([a-z-]+?)(?:-\d+)?\.db$/;
const DAILY_GAP_MS = 20 * 60 * 60 * 1000;

function removeSideFiles(file: string): void {
	for (const ext of ["-wal", "-shm"]) {
		try {
			if (existsSync(file + ext)) unlinkSync(file + ext);
		} catch {
			/* best effort */
		}
	}
}

/** quick_check on a backup file. Never throws. */
export function verifyBackup(file: string): boolean {
	let d: DatabaseSync | null = null;
	try {
		d = new DatabaseSync(file, { readOnly: true });
		return (d.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check === "ok";
	} catch {
		return false;
	} finally {
		d?.close();
		removeSideFiles(file);
	}
}

/** Backups in `dir`, newest first. */
export function listBackups(dir: string): BackupInfo[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.map((f) => ({ f, m: FILE_RE.exec(f) }))
		.filter((x): x is { f: string; m: RegExpExecArray } => x.m !== null)
		.sort((a, b) => b.f.localeCompare(a.f))
		.map(({ f, m }) => {
			const path = join(dir, f);
			return { file: f, path, bytes: statSync(path).size, createdAt: m[1]!, reason: m[2]! };
		});
}

export function rotateBackups(dir: string, keep = KEEP_BACKUPS): string[] {
	const removed = listBackups(dir).slice(keep);
	for (const b of removed) {
		try {
			unlinkSync(b.path);
		} catch {
			/* a locked file is retried next time */
		}
	}
	return removed.map((b) => b.file);
}

/**
 * Secrets that never go into a backup (PLAN section 10a "Records", TASK-164). Every place that stores a
 * `keystore.seal()` result has a rule here (a static test checks this). A restored backup has no API keys, tokens or
 * credential forms: the owner enters them again. Chrome profiles (`browser/`) and customer files (`customers/`) are
 * folders outside the database, so a backup (the database only) never holds them.
 */
export const BACKUP_STRIP: { what: string; table: string; sql: string; left: string }[] = [
	{ what: "AI provider keys", table: "providers", sql: "UPDATE providers SET secret = NULL WHERE secret IS NOT NULL", left: "SELECT count(*) AS n FROM providers WHERE secret IS NOT NULL" },
	{ what: "credential forms", table: "credentials", sql: "DELETE FROM credentials", left: "SELECT count(*) AS n FROM credentials" },
	{ what: "the Gumroad token, the web search key and the Gmail secrets", table: "settings", sql: "DELETE FROM settings WHERE key IN ('gumroad.token', 'web.search.key', 'gmail.clientSecret', 'gmail.refreshToken')", left: "SELECT count(*) AS n FROM settings WHERE key IN ('gumroad.token', 'web.search.key', 'gmail.clientSecret', 'gmail.refreshToken')" },
];
/** A copy in progress. No restore looks at these names. */
const PARTIAL_RE = /^\.partial-.*\.tmp$/;

function removeQuietly(file: string): void {
	try {
		if (existsSync(file)) unlinkSync(file);
	} catch {
		/* a locked file is removed next time */
	}
}

/** Removes copies left by a crash in the middle of a backup: they may still hold secrets. Called at start and before each backup. */
export function removePartialCopies(dir: string): void {
	if (!existsSync(dir)) return;
	for (const f of readdirSync(dir)) if (PARTIAL_RE.test(f) || /^\.partial-.*\.tmp-(wal|shm|journal)$/.test(f)) removeQuietly(join(dir, f));
}

/** Removes the secrets from a copy, then rewrites the file so no deleted bytes stay in free pages. */
function stripSecrets(file: string): void {
	const copy = new DatabaseSync(file);
	try {
		copy.exec("PRAGMA journal_mode = DELETE");
		copy.exec("PRAGMA secure_delete = ON");
		const has = (t: string) => !!copy.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
		copy.exec("BEGIN");
		for (const s of BACKUP_STRIP) if (has(s.table)) copy.exec(s.sql);
		copy.exec("COMMIT");
		copy.exec("VACUUM");
		for (const s of BACKUP_STRIP) {
			if (has(s.table) && Number((copy.prepare(s.left).get() as { n: number }).n) !== 0) throw new Error(`Backup still holds ${s.what}`);
		}
	} finally {
		copy.close();
		removeSideFiles(file);
	}
}

/**
 * Consistent snapshot of a live database using SQLite's online backup API. The copy is made under a temporary name
 * that no restore looks at, its secrets are removed (BACKUP_STRIP), it is verified, and only then is it renamed to a
 * backup name. A copy that fails is deleted and the call throws. The live database is not changed.
 */
export async function createBackup(d: Db, dir: string, reason: BackupReason): Promise<BackupInfo> {
	mkdirSync(dir, { recursive: true });
	// A crash in an earlier backup may have left a copy that still has its secrets.
	removePartialCopies(dir);
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	let path = join(dir, `rozi-${stamp}-${reason}.db`);
	for (let n = 1; existsSync(path); n++) path = join(dir, `rozi-${stamp}-${reason}-${n}.db`);
	const tmp = join(dir, `.partial-${basename(path)}.tmp`);
	try {
		await sqliteBackup(d, tmp);
		stripSecrets(tmp);
		if (!verifyBackup(tmp)) throw new Error("Backup failed its integrity check");
		renameSync(tmp, path);
	} catch (err) {
		for (const f of [tmp, `${tmp}-wal`, `${tmp}-shm`, `${tmp}-journal`]) removeQuietly(f);
		throw err;
	}
	rotateBackups(dir);
	const file = basename(path);
	return { file, path, bytes: statSync(path).size, createdAt: stamp, reason };
}

/** Takes a daily backup when the newest one is older than 20 hours. */
export async function dailyBackupIfDue(d: Db, dir: string): Promise<BackupInfo | null> {
	const newest = listBackups(dir)[0];
	if (newest && Date.now() - statSync(newest.path).mtimeMs < DAILY_GAP_MS) return null;
	return createBackup(d, dir, "daily");
}

/** Newest backup that passes quick_check, or null. Used to recover from a damaged database. */
export function newestGoodBackup(dir: string): BackupInfo | null {
	return listBackups(dir).find((b) => verifyBackup(b.path)) ?? null;
}
