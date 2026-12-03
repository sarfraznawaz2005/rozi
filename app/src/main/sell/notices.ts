import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { DepScan } from "@shared/sell/licenses";

/**
 * The third-party notices file (TASK-176). The ONLY file in src/main/sell that writes, and it writes only inside
 * Rozi's own Projects folder (`projects/<slug>/sale-kit/`), never in the owner's app folder.
 * A lock file gives names and licence ids, not licence texts: the file says so.
 */
export class NoticesError extends Error {}

function safeIn(dir: string, name: string): string {
	const full = resolve(dir, name);
	const rel = relative(dir, full);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new NoticesError("The path leaves the project folder.");
	mkdirSync(dirname(full), { recursive: true });
	const r = relative(realpathSync(dir), realpathSync(dirname(full)));
	if (r.startsWith("..") || isAbsolute(r)) throw new NoticesError("The path leaves the project folder.");
	return full;
}

export function noticesText(appName: string, d: DepScan): string {
	const shipped = d.deps.filter((x) => !x.dev).sort((a, b) => a.name.localeCompare(b.name));
	const lines = [
		`THIRD-PARTY NOTICES for ${appName}`,
		"",
		`This app includes the packages below. Each is used under its own licence.`,
		`Made by Rozi from ${d.file ?? "the app's lock file"}. It lists names and licence ids only, not the licence texts.`,
		"Before you sell, add each licence text that requires it (for example MIT and BSD ask for the copyright notice).",
		"",
		...shipped.map((x) => `- ${x.name}${x.version ? ` ${x.version}` : ""}: ${x.license ?? "licence not given"}`),
		"",
	];
	return lines.join("\r\n");
}

/** Writes projects/<slug>/sale-kit/THIRD-PARTY-NOTICES.txt and returns the path shown to the owner. */
export function writeNotices(projectsRoot: string, slug: string, appName: string, d: DepScan, appFolder: string | null = null): string {
	mkdirSync(projectsRoot, { recursive: true });
	if (!/^[a-z0-9][a-z0-9-]{0,80}$/.test(slug)) throw new NoticesError("Bad project name.");
	const file = safeIn(projectsRoot, join(slug, "sale-kit", "THIRD-PARTY-NOTICES.txt"));
	if (appFolder && overlaps(dirname(file), appFolder)) throw new NoticesError("The kit folder and the app folder overlap. Rozi writes nothing in the app folder.");
	writeFileSync(file, noticesText(appName, d), "utf8");
	return file;
}

export const sha256 = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");

/** True when one folder is the other or inside it (real paths, so links and junctions count). */
function overlaps(a: string, b: string): boolean {
	const ra = realpathSync(a);
	const rb = realpathSync(b);
	const inside = (x: string, y: string) => {
		const r = relative(y, x);
		return r === "" || (!r.startsWith("..") && !isAbsolute(r));
	};
	return inside(ra, rb) || inside(rb, ra);
}

/**
 * The fix kit writer (TASK-178): files go only to `projects/<slug>/<part>/`. A file Rozi wrote before and the owner
 * changed since (its hash is not the one Rozi wrote) is kept, not overwritten. A file Rozi did not write is kept too.
 * The kit folder may not be in the app folder, and the app folder may not be in the kit folder.
 */
export function writeKitFiles(
	projectsRoot: string,
	slug: string,
	part: "sale-kit" | "fix-brief" | "marketing-kit",
	appFolder: string,
	files: { path: string; content: string }[],
	previous: Record<string, string>,
): { dir: string; written: { path: string; sha256: string }[]; kept: string[] } {
	mkdirSync(projectsRoot, { recursive: true });
	if (!/^[a-z0-9][a-z0-9-]{0,80}$/.test(slug)) throw new NoticesError("Bad project name.");
	const dir = join(projectsRoot, slug, part);
	mkdirSync(dir, { recursive: true });
	if (overlaps(dir, appFolder)) throw new NoticesError("The kit folder and the app folder overlap. Rozi writes nothing in the app folder.");
	const written: { path: string; sha256: string }[] = [];
	const kept: string[] = [];
	for (const f of files) {
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(f.path)) throw new NoticesError(`Bad file name: ${f.path}`);
		const full = safeIn(dir, f.path);
		if (existsSync(full)) {
			const now = sha256(readFileSync(full, "utf8"));
			if (previous[f.path] !== now) {
				kept.push(f.path);
				continue;
			}
		}
		writeFileSync(full, f.content, "utf8");
		written.push({ path: f.path, sha256: sha256(f.content) });
	}
	return { dir, written, kept };
}

/** Reads back files Rozi wrote in its own kit or brief folder (for the scan and the approval hash). */
export function readKitFiles(dir: string, paths: string[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (const p of paths) {
		const full = safeIn(dir, p);
		out[p] = existsSync(full) ? readFileSync(full, "utf8") : "";
	}
	return out;
}

/** Writes the approved fix brief zip next to its folder, in Rozi's Projects folder. */
export function writeZipNextTo(dir: string, zipName: string, data: Buffer): string {
	if (!/^[a-z0-9][a-z0-9-]{0,80}\.zip$/.test(zipName)) throw new NoticesError("Bad zip name.");
	const full = safeIn(dirname(dir), zipName);
	writeFileSync(full, data);
	return full;
}

/**
 * The product file for the store draft (TASK-181): read only, never changed. A folder or an empty file is refused.
 * The size cap is checked on the bytes read.
 */
export function readProductFile(path: string, maxBytes: number): { real: string; bytes: Uint8Array; size: number; sha256: string } {
	const real = realpathSync(path);
	let bytes: Buffer;
	try {
		bytes = readFileSync(real);
	} catch {
		throw new Error("Pick a file, not a folder.");
	}
	if (bytes.length === 0) throw new Error("The file is empty.");
	if (bytes.length > maxBytes) throw new Error("The file is bigger than 250 MB.");
	return { real, bytes, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}
