import * as fsp from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { SECRET_FORMATS } from "../builds/scan";
import { hasKnownSecret, redact } from "../security/redact";

/**
 * The safe read-only folder reader (TASK-173, PLAN section 7b). Rozi never changes the owner's app folder:
 * - Only read calls: readdir, lstat, realpath, and readFile with flag "r". There is no write, rename, delete or
 *   chmod in this file (a unit test checks the source).
 * - Skipped by name, before anything is opened: node_modules, .git, build output and tool caches.
 * - Secret files (.env, .env.*, *.pem, *.key, *.p12, *.pfx, credentials/, secrets/, and key stores) are never
 *   opened. Only their names are reported.
 * - Links and junctions are not followed; every path is checked to stay inside the folder.
 * - Caps: files listed, bytes per file, and total text per scan.
 * Secret values in the text that is read are removed by code before the text goes anywhere; only file and line are kept.
 */
export interface ReaderFs {
	readdir: (p: string) => Promise<{ name: string; isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }[]>;
	lstat: (p: string) => Promise<{ size: number; isFile(): boolean; isSymbolicLink(): boolean }>;
	realpath: (p: string) => Promise<string>;
	readFile: (p: string) => Promise<Buffer>;
}
export const nodeReaderFs: ReaderFs = {
	readdir: (p) => fsp.readdir(p, { withFileTypes: true }),
	lstat: (p) => fsp.lstat(p),
	realpath: (p) => fsp.realpath(p),
	readFile: (p) => fsp.readFile(p, { flag: "r" }),
};

const SKIP_DIRS = new Set(
	[
		"node_modules",
		".git",
		".svn",
		".hg",
		"dist",
		"build",
		"out",
		"release",
		"releases",
		"target",
		"bin",
		"obj",
		".next",
		".nuxt",
		".svelte-kit",
		".output",
		".gradle",
		".dart_tool",
		"pods",
		"deriveddata",
		"vendor",
		"__pycache__",
		".venv",
		"venv",
		"env",
		"coverage",
		".idea",
		".vs",
		".vscode",
		".turbo",
		".cache",
		".expo",
		"bower_components",
	].map((x) => x.toLowerCase()),
);
const SECRET_DIRS = new Set(["credentials", "secrets", ".ssh", ".aws"]);
/** Secret files by name. Case does not matter (Windows). */
export const SECRET_FILE = /(^\.env$|^\.env\..+|\.pem$|\.key$|\.p12$|\.pfx$|\.jks$|\.keystore$|^id_(rsa|dsa|ecdsa|ed25519)$|^\.npmrc$|^\.pypirc$|^\.netrc$|^credentials(\.[a-z]+)?$|^secrets?\.(json|ya?ml|toml)$)/i;

export const MAX_FILES = 4000;
export const MAX_FILE_BYTES = 200_000;
/** The most a code-only read takes (a lock file). */
export const MAX_CODE_BYTES = 20_000_000;

export interface FolderListing {
	files: string[];
	/** Secret files and folders: names only, never opened. */
	secretNames: string[];
	skippedDirs: string[];
	links: string[];
	truncated: boolean;
}

export class ReaderError extends Error {}

/**
 * opts.skipTools false: a build output folder the owner picked is listed with its build, bin and out folders (secret
 * files and links are still never opened or followed).
 */
export function createFolderReader(root: string, fs: ReaderFs = nodeReaderFs, opts: { skipTools?: boolean } = {}) {
	const skipTools = opts.skipTools ?? true;
	let realRoot: string | null = null;
	let listed: Set<string> | null = null;
	const rootReal = async () => {
		realRoot ??= await fs.realpath(root);
		return realRoot;
	};
	const inside = (real: string, base: string) => {
		const r = relative(base, real);
		return r === "" || (!r.startsWith("..") && !r.includes(`..${sep}`) && !/^[A-Za-z]:/.test(r));
	};

	return {
		root,
		/** Walks the folder. Nothing is opened, only listed. */
		async list(): Promise<FolderListing> {
			const base = await rootReal();
			const out: FolderListing = { files: [], secretNames: [], skippedDirs: [], links: [], truncated: false };
			const walk = async (dir: string, rel: string, depth: number) => {
				if (depth > 12 || out.truncated) return;
				let entries: Awaited<ReturnType<ReaderFs["readdir"]>>;
				try {
					entries = await fs.readdir(dir);
				} catch {
					return;
				}
				entries.sort((a, b) => a.name.localeCompare(b.name));
				for (const e of entries) {
					const r = rel ? `${rel}/${e.name}` : e.name;
					const lname = e.name.toLowerCase();
					if (e.isSymbolicLink()) {
						out.links.push(r);
						continue;
					}
					if (e.isDirectory()) {
						if (SECRET_DIRS.has(lname)) out.secretNames.push(`${r}/`);
						else if (SKIP_DIRS.has(lname) && (skipTools || lname === "node_modules" || lname === ".git")) out.skippedDirs.push(r);
						else await walk(join(dir, e.name), r, depth + 1);
						continue;
					}
					if (!e.isFile()) continue;
					if (SECRET_FILE.test(e.name)) {
						out.secretNames.push(r);
						continue;
					}
					if (out.files.length >= MAX_FILES) {
						out.truncated = true;
						return;
					}
					out.files.push(r);
				}
			};
			await walk(base, "", 0);
			listed = new Set(out.files);
			return out;
		},
		/** Reads one listed text file, at most MAX_FILE_BYTES. null for binary, too big, or outside the folder. */
		/** maxBytes above MAX_FILE_BYTES is for code-only reads (lock files), never for text sent to AI. */
		async readText(rel: string, maxBytes = MAX_FILE_BYTES): Promise<string | null> {
			if (!listed) throw new ReaderError("List the folder first.");
			if (!listed.has(rel)) throw new ReaderError("Rozi reads only files from the folder list.");
			const name = rel.split("/").pop() ?? rel;
			if (SECRET_FILE.test(name) || rel.split("/").some((p) => SECRET_DIRS.has(p.toLowerCase()))) throw new ReaderError("Secret files are never opened.");
			const base = await rootReal();
			const p = join(base, ...rel.split("/"));
			const st = await fs.lstat(p);
			if (st.isSymbolicLink() || !st.isFile() || st.size > Math.min(maxBytes, MAX_CODE_BYTES)) return null;
			const real = await fs.realpath(p);
			if (!inside(real, base)) return null;
			const buf = await fs.readFile(real);
			if (buf.subarray(0, 8000).includes(0)) return null;
			return buf.toString("utf8");
		},
	};
}
export type FolderReader = ReturnType<typeof createFolderReader>;

/**
 * Removes secret values from text read from the folder. Returns the clean text and where secrets were (file and line,
 * never the value). Runs before any text goes to AI, a log or the database.
 */
/** Extra shapes for app folders (the shared formats start with \b, which misses DB_PASSWORD= and the like). */
const APP_SECRET_FORMATS: [RegExp, string, string][] = [
	// NAME_WITH_PASSWORD / SECRET / TOKEN / KEY = value, in .env style, JSON, YAML or code. The name stays, the value goes.
	[/((?:[A-Za-z0-9]+[_.-])*(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|private[_-]?key|access[_-]?key|client[_-]?secret|auth[_-]?key|credentials?)(?:[_.-][A-Za-z0-9]+)*["']?\s*[:=]\s*["']?)([^\s"',;]{6,})/gi, "a secret value", "$1[secret removed]"],
	// A user and password inside a connection address: scheme://user:password@host
	[/([a-z][a-z0-9+.-]*:\/\/[^\s:/@"']+:)([^\s@/"']+)@/gi, "a password in an address", "$1[secret removed]@"],
	// Stripe-style keys with underscores.
	[/\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/g, "a payment key", "[secret removed]"],
];
const PEM_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;

export function removeSecrets(name: string, text: string): { text: string; found: string[] } {
	const found: string[] = [];
	// Whole private key blocks first: they span lines (or sit in one JSON string with \n).
	const noPem = text.replace(PEM_BLOCK, (m, at: number) => {
		found.push(`${name} line ${text.slice(0, at).split("\n").length}: looks like a private key.`);
		return "[private key removed]".concat("\n".repeat((m.match(/\n/g) ?? []).length));
	});
	const lines = noPem.split(/\r?\n/).map((line, i) => {
		let l = line;
		const known = hasKnownSecret(l);
		for (const [re, what, rep] of APP_SECRET_FORMATS) {
			const g = new RegExp(re.source, re.flags);
			if (g.test(l)) {
				found.push(`${name} line ${i + 1}: looks like ${what}.`);
				l = l.replace(new RegExp(re.source, re.flags), rep);
			}
		}
		for (const [re, what] of SECRET_FORMATS) {
			const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
			if (g.test(l)) {
				found.push(`${name} line ${i + 1}: looks like ${what}.`);
				l = l.replace(new RegExp(re.source, g.flags), "[secret removed]");
			}
		}
		const r = redact(l);
		if (r !== l || known) {
			if (!found.some((f) => f.startsWith(`${name} line ${i + 1}:`))) found.push(`${name} line ${i + 1}: looks like a secret value.`);
			l = r;
		}
		return l;
	});
	return { text: lines.join("\n"), found };
}
