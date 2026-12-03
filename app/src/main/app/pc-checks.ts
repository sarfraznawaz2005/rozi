import { randomUUID } from "node:crypto";
import { existsSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findBrowser } from "@shared/browser/sites";
import type { PcCheck } from "@shared/ipc/app";

/**
 * First-run checks (TASK-165): what this PC needs before Rozi can work. Plain code, read only, except one small test
 * file in the data folder (written and removed at once). Shown on the last setup step and in Settings.
 * - A browser: Chrome, or Edge. Website tools and sign-ins need one (TASK-117).
 * - Free space on the drive of Rozi's data folder: under 1 GB is a warning, under 200 MB fails (backups, files).
 * - The data folder can be written.
 */
export const DISK_WARN_BYTES = 1024 ** 3;
export const DISK_FAIL_BYTES = 200 * 1024 ** 2;
export const CHROME_URL = "https://www.google.com/chrome/";

export interface PcCheckDeps {
	env: Record<string, string | undefined>;
	exists: (p: string) => boolean;
	dataDir: string;
	freeBytes: (dir: string) => number;
	writable: (dir: string) => boolean;
}

const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;

export function pcChecks(d: PcCheckDeps): PcCheck[] {
	const out: PcCheck[] = [];
	const b = findBrowser(d.env, d.exists);
	if (b?.channel === "chrome") out.push({ id: "browser", level: "ok", title: "Google Chrome is installed", detail: "Website tools and sign-ins use it.", link: null });
	else if (b) out.push({ id: "browser", level: "ok", title: "Microsoft Edge is installed", detail: "Chrome is not installed, so Rozi uses Edge for website tools and sign-ins.", link: null });
	else
		out.push({
			id: "browser",
			level: "fail",
			title: "No Chrome or Edge on this PC",
			detail: "Website tools and sign-ins need Google Chrome (or Microsoft Edge). Install Chrome, then select Check again. Other parts of Rozi work without it.",
			link: CHROME_URL,
		});
	let free: number | null = null;
	try {
		free = d.freeBytes(d.dataDir);
	} catch {
		free = null;
	}
	if (free === null) out.push({ id: "disk", level: "warn", title: "Free disk space is not known", detail: "Rozi could not read the free space of its drive.", link: null });
	else if (free < DISK_FAIL_BYTES) out.push({ id: "disk", level: "fail", title: `Only ${gb(free)} free on Rozi's drive`, detail: "Rozi needs at least 0.2 GB for its data and backups. Free some space, then select Check again.", link: null });
	else if (free < DISK_WARN_BYTES) out.push({ id: "disk", level: "warn", title: `Only ${gb(free)} free on Rozi's drive`, detail: "Backups and customer files need space. 1 GB or more is better.", link: null });
	else out.push({ id: "disk", level: "ok", title: `${gb(free)} free on Rozi's drive`, detail: "Enough for data and backups.", link: null });
	const w = (() => {
		try {
			return d.writable(d.dataDir);
		} catch {
			return false;
		}
	})();
	out.push(
		w
			? { id: "data-folder", level: "ok", title: "Rozi can save its data", detail: "The data folder can be written.", link: null }
			: { id: "data-folder", level: "fail", title: "Rozi cannot save its data", detail: "The data folder cannot be written. Close other programs that may lock it (for example a sync or backup tool), then start Rozi again.", link: null },
	);
	return out;
}

/** The real PC. */
export function realPcCheckDeps(dataDir: string): PcCheckDeps {
	return {
		env: process.env,
		exists: existsSync,
		dataDir,
		freeBytes: (dir) => {
			const s = statfsSync(dir);
			return Number(s.bavail) * Number(s.bsize);
		},
		writable: (dir) => {
			const f = join(dir, `.write-check-${randomUUID()}.tmp`);
			writeFileSync(f, "ok");
			rmSync(f, { force: true });
			return true;
		},
	};
}
