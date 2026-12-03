/**
 * Dependency licences (TASK-176, PLAN 7b "Store and tool facts"). Own code, no package:
 * - npm package-lock.json version 2 and 3: `packages["node_modules/x"]` has `version`, `license` and `dev`.
 * - composer.lock: `packages` (shipped) and `packages-dev` (not shipped), each with `license: [...]`.
 * - The owner's own tool output: `pnpm licenses list --json` (licence name -> packages).
 * - A CycloneDX JSON SBOM (`bom.json`, `sbom.json` or `*.cdx.json` in the app folder), made by the owner with any
 *   CycloneDX tool (TASK-219). It covers app types whose lock files keep no licences: Flutter, Gradle, Python, Rust,
 *   Go, .NET, SwiftPM. A component with scope "excluded" is not shipped; one with no licence is "unclear".
 * - Other locks keep no licence: the owner runs the tool's command or answers.
 * A lock gives names and licence ids, not licence texts.
 */
export interface Dep {
	name: string;
	version: string | null;
	license: string | null;
	dev: boolean;
}
export interface DepScan {
	source: "package-lock" | "composer-lock" | "pnpm-licenses" | "cyclonedx" | null;
	file: string | null;
	deps: Dep[];
	/** When Rozi cannot read the licences: the command the owner runs in the app folder. */
	command: string | null;
	note: string | null;
}

export type LicenseClass = "permissive" | "weak-copyleft" | "strong-copyleft" | "unclear";

const PERMISSIVE = /^(MIT|MIT-0|ISC|0BSD|BSD-[0-9]-Clause(-[A-Za-z]+)?|BSD|Apache-2\.0|Apache 2\.0|Zlib|Unlicense|CC0-1\.0|BlueOak-1\.0\.0|Python-2\.0|PSF-2\.0|WTFPL|X11|Artistic-2\.0|CC-BY-[34]\.0|OFL-1\.1|BSL-1\.0)$/i;
const WEAK = /^(LGPL-[0-9.]+(-only|-or-later|\+)?|MPL-[0-9.]+|EPL-[0-9.]+|CDDL-[0-9.]+)$/i;
const STRONG = /^(A?GPL-[0-9.]+(-only|-or-later|\+)?|GPL|AGPL|SSPL-1\.0|EUPL-[0-9.]+|OSL-3\.0)$/i;

/** One SPDX expression. "(MIT OR GPL-3.0)" may pick MIT, so it is permissive; "MIT AND GPL-3.0" is copyleft. */
export function classifyLicense(expr: string | null): LicenseClass {
	if (!expr || !expr.trim()) return "unclear";
	const e = expr.trim().replace(/^\((.*)\)$/, "$1");
	if (/\s+OR\s+/i.test(e)) {
		const parts = e.split(/\s+OR\s+/i).map((p) => classifyLicense(p));
		const order: LicenseClass[] = ["permissive", "weak-copyleft", "strong-copyleft", "unclear"];
		return order.find((c) => parts.includes(c)) ?? "unclear";
	}
	if (/\s+AND\s+/i.test(e)) {
		const parts = e.split(/\s+AND\s+/i).map((p) => classifyLicense(p));
		const order: LicenseClass[] = ["unclear", "strong-copyleft", "weak-copyleft", "permissive"];
		return order.find((c) => parts.includes(c)) ?? "unclear";
	}
	const one = e.replace(/\s+WITH\s+.+$/i, "").trim();
	if (PERMISSIVE.test(one)) return "permissive";
	if (WEAK.test(one)) return "weak-copyleft";
	if (STRONG.test(one)) return "strong-copyleft";
	return "unclear";
}

type J = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const licOf = (v: unknown): string | null => {
	if (typeof v === "string") return v || null;
	if (Array.isArray(v)) return v.filter((x) => typeof x === "string").join(" OR ") || null;
	if (v && typeof v === "object" && typeof (v as J).type === "string") return (v as J).type as string;
	return null;
};

export function parsePackageLock(text: string): Dep[] | null {
	let j: J;
	try {
		j = JSON.parse(text) as J;
	} catch {
		return null;
	}
	const pk = j.packages as Record<string, J> | undefined;
	if (!pk || typeof pk !== "object") return null; // lockfile version 1 has no licences
	const out: Dep[] = [];
	for (const [key, p] of Object.entries(pk)) {
		if (!key.includes("node_modules/") || p.link === true) continue;
		const name = str(p.name) ?? key.slice(key.lastIndexOf("node_modules/") + 13);
		out.push({ name, version: str(p.version), license: licOf(p.license), dev: p.dev === true || p.devOptional === true });
	}
	return out;
}

export function parseComposerLock(text: string): Dep[] | null {
	let j: J;
	try {
		j = JSON.parse(text) as J;
	} catch {
		return null;
	}
	const rows = (list: unknown, dev: boolean) => (Array.isArray(list) ? (list as J[]) : []).map((p) => ({ name: String(p.name ?? "?"), version: str(p.version), license: licOf(p.license), dev }));
	if (!Array.isArray(j.packages)) return null;
	return [...rows(j.packages, false), ...rows(j["packages-dev"], true)];
}

/** CycloneDX JSON: `{ bomFormat: "CycloneDX", components: [{ group, name, version, scope, licenses: [...] }] }`. */
export function parseCycloneDx(text: string): Dep[] | null {
	let j: J;
	try {
		j = JSON.parse(text) as J;
	} catch {
		return null;
	}
	if (!j || j.bomFormat !== "CycloneDX" || !Array.isArray(j.components)) return null;
	const out: Dep[] = [];
	const walk = (list: unknown) => {
		for (const c of Array.isArray(list) ? (list as J[]) : []) {
			if (!c || typeof c !== "object") continue;
			const type = str(c.type);
			if (!type || ["library", "framework"].includes(type)) {
				const group = str(c.group);
				const name = str(c.name) ?? "?";
				const lic = (Array.isArray(c.licenses) ? (c.licenses as J[]) : []).flatMap((l) => {
					if (typeof l?.expression === "string") return [`(${l.expression})`];
					const x = l?.license as J | undefined;
					const v = str(x?.id) ?? str(x?.name);
					return v ? [v] : [];
				});
				out.push({ name: group ? `${group}${group.startsWith("@") ? "/" : ":"}${name}` : name, version: str(c.version), license: lic.length ? lic.join(" AND ") : null, dev: c.scope === "excluded" });
			}
			walk(c.components);
		}
	};
	walk(j.components);
	return out;
}

/** `pnpm licenses list --json`: { "MIT": [{ name, versions: [...] }], ... }. Dev packages are not marked: all count. */
export function parsePnpmLicenses(text: string): Dep[] | null {
	let j: J;
	try {
		j = JSON.parse(text) as J;
	} catch {
		return null;
	}
	if (!j || typeof j !== "object" || Array.isArray(j)) return null;
	const out: Dep[] = [];
	for (const [lic, list] of Object.entries(j)) {
		if (!Array.isArray(list)) return null;
		for (const p of list as J[]) out.push({ name: String(p.name ?? "?"), version: Array.isArray(p.versions) ? String(p.versions[0] ?? "") || null : str(p.version), license: lic === "Unknown" ? null : lic, dev: false });
	}
	return out;
}

/** What the owner runs when Rozi cannot read licences from the folder. */
export function licenseCommand(files: string[]): { command: string | null; note: string } {
	const has = (n: string) => files.some((f) => f.toLowerCase() === n);
	if (has("pnpm-lock.yaml")) return { command: "pnpm licenses list --json > licenses.json", note: "pnpm's lock file keeps no licences. Run the command in the app folder, then press Re-check." };
	if (has("yarn.lock")) return { command: "npm install --package-lock-only", note: "yarn's lock file keeps no licences. The command makes a package-lock.json from package.json without installing anything; then press Re-check." };
	if (has("package.json")) return { command: "npm install --package-lock-only", note: "No package-lock.json found. The command makes one without installing anything; then press Re-check." };
	if (has("composer.json")) return { command: "composer update --lock", note: "No composer.lock found." };
	const other = files.some((f) => /(^|\/)(pubspec\.yaml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|requirements\.txt|pyproject\.toml|cargo\.toml|go\.mod|package\.swift|[^/]+\.csproj)$/i.test(f));
	const sbom = "set FETCH_LICENSE=true && npx @cyclonedx/cdxgen -r . -o bom.json";
	if (other)
		return {
			command: sbom,
			note: "This app type's lock file keeps no licences. Make a CycloneDX licence list named bom.json in the app folder, for example with OWASP's cdxgen (Apache-2.0) as shown; then press Re-check. Packages it lists with no licence become questions for you.",
		};
	return { command: null, note: "Rozi cannot read the licences of this app type. Make a CycloneDX licence list named bom.json in the app folder, or check the licences yourself." };
}
