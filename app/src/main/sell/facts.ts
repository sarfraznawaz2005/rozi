import type { AppKind, Framework } from "@shared/sell/apptype";
import type { FolderFacts } from "@shared/sell/checklist";
import { type DepScan, licenseCommand, parseComposerLock, parseCycloneDx, parsePackageLock, parsePnpmLicenses } from "@shared/sell/licenses";
import { DRAFT_MARKER } from "@shared/sell/salekit";
import { SECRET_FORMATS } from "../builds/scan";
import { type FolderReader, MAX_CODE_BYTES } from "./reader";

/**
 * Folder facts for the readiness checklist (TASK-175, TASK-176). Plain code over the safe reader. Nothing here goes
 * to AI: the text read stays in this function, and only file names, line numbers and found names come out.
 */
const TEXT_EXT = /\.(js|cjs|mjs|jsx|ts|tsx|vue|svelte|json|ya?ml|toml|ini|cfg|config|xml|plist|gradle|kts|properties|py|cs|csproj|xaml|dart|java|kt|swift|m|php|blade\.php|rb|go|rs|c|cc|cpp|h|hpp|html?|md|txt|sh|bat|ps1|env\.sample)$/i;
const LOCKS = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|composer\.lock|pubspec\.lock|cargo\.lock|poetry\.lock|gemfile\.lock|licenses\.json|s?bom\.json|[^/]+\.cdx\.json)$/i;
const MAX_SCAN_FILES = 1500;
const MAX_SCAN_BYTES = 60_000_000;
/** One text file for the code-only scan (never sent to AI). */
const MAX_ONE_FILE = 5_000_000;

/** The strict secret shapes for a Fail (no name-based guess: "password: string" is not a secret). */
const STRICT: [RegExp, string][] = [
	...SECRET_FORMATS,
	[/\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/, "a payment key"],
	[/[a-z][a-z0-9+.-]*:\/\/[^\s:/@"']+:[^\s@/"'$]{3,}@/i, "a password in an address"],
];

const TELEMETRY = /^(@sentry\/.+|sentry-sdk|sentry_flutter|posthog.*|mixpanel.*|@segment\/.+|analytics-node|react-ga4?|@amplitude\/.+|@bugsnag\/.+|logrocket|@datadog\/.+|applicationinsights|microsoft\.applicationinsights.*|@vercel\/analytics|plausible-tracker|firebase_analytics|@react-native-firebase\/analytics|universal-analytics|sentry)$/i;
const AI_PKGS = /^(openai|@anthropic-ai\/sdk|anthropic|@google\/generative-ai|@google\/genai|google-generativeai|google_generative_ai|langchain|@langchain\/.+|ollama|cohere-ai|cohere|@mistralai\/mistralai|mistralai|replicate|groq-sdk|groq|ai|together-ai|dart_openai|azure\.ai\.openai|openai-dotnet|@ai-sdk\/.+|llamaindex|transformers)$/i;
const UPDATERS = /^(electron-updater|update-electron-app|electron-squirrel-startup|@tauri-apps\/plugin-updater|autoupdater\.net\.official|velopack|squirrel\.windows|pyupdater|tufup|sparkle|in_app_update|upgrader)$/i;

export function versionOf(texts: Record<string, string>): string | null {
	for (const [f, t] of Object.entries(texts)) {
		const name = f.split("/").pop()!.toLowerCase();
		let m: RegExpExecArray | null = null;
		if (name === "package.json" || name === "tauri.conf.json" || name === "app.json") m = /"version"\s*:\s*"([^"]{1,40})"/.exec(t);
		else if (name === "pubspec.yaml") m = /^version:\s*([^\s#]{1,40})/m.exec(t);
		else if (name.endsWith(".csproj")) m = /<(?:Version|AssemblyVersion|ApplicationDisplayVersion)>([^<]{1,40})</.exec(t);
		else if (name === "cargo.toml" || name === "pyproject.toml") m = /^version\s*=\s*"([^"]{1,40})"/m.exec(t);
		else if (name === "build.gradle" || name === "build.gradle.kts") m = /versionName\s*=?\s*"([^"]{1,40})"/.exec(t);
		if (m) return m[1]!;
	}
	return null;
}

/** Package names the app ships with (not dev tools), from its manifests. */
function shippedNames(texts: Record<string, string>): string[] {
	const out: string[] = [];
	for (const [f, t] of Object.entries(texts)) {
		const name = f.split("/").pop()!.toLowerCase();
		try {
			if (name === "package.json") out.push(...Object.keys((JSON.parse(t) as { dependencies?: object }).dependencies ?? {}));
			else if (name === "composer.json") out.push(...Object.keys((JSON.parse(t) as { require?: object }).require ?? {}));
		} catch {
			/* not JSON */
		}
		if (name.endsWith(".csproj")) for (const m of t.matchAll(/<PackageReference\s+Include="([^"]+)"/gi)) out.push(m[1]!);
		if (name === "requirements.txt") for (const l of t.split(/\r?\n/)) if (/^[A-Za-z0-9_.-]+/.test(l)) out.push(/^[A-Za-z0-9_.-]+/.exec(l)![0]);
		if (name === "pubspec.yaml") {
			const block = /^dependencies:\s*\n((?:[ \t]+.*\n?)*)/m.exec(t)?.[1] ?? "";
			for (const m of block.matchAll(/^[ \t]{2}([a-z0-9_]+)\s*:/gm)) out.push(m[1]!);
		}
		if (name === "build.gradle" || name === "build.gradle.kts") for (const m of t.matchAll(/implementation\s*\(?\s*["']([\w.-]+):([\w.-]+)/g)) out.push(m[2]!);
	}
	return [...new Set(out)];
}

export async function gatherFolderFacts(reader: FolderReader, framework: Framework, kind: AppKind): Promise<FolderFacts> {
	const l = await reader.list();
	const files = l.files;
	const lower = files.map((f) => f.toLowerCase());
	const shallow = (i: number) => lower[i]!.split("/").length <= 2;
	// A Rozi draft that still holds its marker line does not count as a doc (TASK-178).
	const isDraft = (f: string) => texts[f]?.includes(DRAFT_MARKER) ?? false;
	const findDoc = (re: RegExp) => files.find((f, i) => shallow(i) && re.test(lower[i]!.split("/").pop()!) && !isDraft(f)) ?? null;

	// Read the text files once (code only), with caps.
	const texts: Record<string, string> = {};
	let bytes = 0;
	const all = files.filter((f) => TEXT_EXT.test(f) && !LOCKS.test(f));
	const scanSkipped = all.slice(MAX_SCAN_FILES);
	for (const f of all.slice(0, MAX_SCAN_FILES)) {
		if (bytes > MAX_SCAN_BYTES) {
			scanSkipped.push(f);
			continue;
		}
		const t = await reader.readText(f, MAX_ONE_FILE);
		if (t === null) {
			scanSkipped.push(f);
			continue;
		}
		texts[f] = t;
		bytes += t.length;
	}
	const manifestTexts = Object.fromEntries(Object.entries(texts).filter(([f]) => /(^|\/)(package\.json|composer\.json|pubspec\.yaml|requirements\.txt|[^/]+\.csproj|build\.gradle(\.kts)?|tauri\.conf\.json|app\.json|cargo\.toml|pyproject\.toml)$/i.test(f) && f.split("/").length <= 3));
	const docTexts = Object.entries(texts).filter(([f]) => /\.(md|txt|html?)$/i.test(f) && f.split("/").length <= 3 && !isDraft(f));
	const unfilledDrafts = Object.keys(texts).filter((f) => isDraft(f));
	const headingIn = (re: RegExp) => {
		for (const [f, t] of docTexts) {
			const m = t.split(/\r?\n/).findIndex((line) => /^\s{0,3}#{1,6}\s/.test(line) && re.test(line));
			if (m >= 0) return `${f} line ${m + 1}: "${t.split(/\r?\n/)[m]!.trim().slice(0, 60)}"`;
		}
		return null;
	};
	const lineIn = (re: RegExp, pool = docTexts) => {
		for (const [f, t] of pool) {
			const i = t.split(/\r?\n/).findIndex((line) => re.test(line));
			if (i >= 0) return `${f} line ${i + 1}`;
		}
		return null;
	};

	// Docs
	const readme = findDoc(/^readme(\.[a-z]+)?$/);
	const licenseFile = findDoc(/^licen[cs]e(\.[a-z]+)?$/);
	const licText = licenseFile ? (texts[licenseFile] ?? "") : "";
	const openSource = /Permission is hereby granted|Apache License|GNU (LESSER |AFFERO )?GENERAL PUBLIC|Redistribution and use in source|Mozilla Public License|ISC License|This is free and unencumbered|Creative Commons/i.test(licText);
	const docs: FolderFacts["docs"] = {
		readme,
		changelog: findDoc(/^(changelog|changes|history|release-?notes)(\.[a-z]+)?$/),
		eula: findDoc(/^(eula|end-user-licen[cs]e.*)(\.[a-z]+)?$/),
		license: licenseFile,
		licenseKind: licenseFile ? (openSource ? "open-source" : "proprietary") : null,
		privacy: findDoc(/^privacy(-policy)?(\.[a-z]+)?$/) ?? headingIn(/privacy/i),
		install: findDoc(/^install(ation)?(\.[a-z]+)?$/) ?? headingIn(/\b(install|installation|setup|getting started)\b/i),
		faq: findDoc(/^faq(\.[a-z]+)?$/) ?? headingIn(/\b(faq|frequently asked|questions)\b/i),
		uninstall: findDoc(/^uninstall(\.[a-z]+)?$/) ?? headingIn(/\b(uninstall|remove the app|removing)\b/i),
		support: lineIn(/\b[\w.+-]+@[\w-]+(\.[\w-]+)+\b/) ?? lineIn(/(support|contact|issues|help)\b.*https?:\/\//i),
		smartscreen: lineIn(/smartscreen/i),
		deploy: findDoc(/^deploy(ment)?(\.[a-z]+)?$/) ?? headingIn(/\bdeploy/i),
	};

	// Packages
	const shipped = shippedNames(manifestTexts);
	const allPkgText = Object.entries(manifestTexts)
		.map(([, t]) => t)
		.join("\n");
	const updater = shipped.find((n) => UPDATERS.test(n)) ?? (/"updater"\s*:\s*\{/.test(allPkgText) ? "tauri.conf.json: updater" : null);

	// Code-wide checks
	const secretHits: string[] = [];
	const debugFlags: string[] = [];
	const licenseCheckHint: string[] = [];
	for (const [f, t] of Object.entries(texts)) {
		const isDoc = /\.(md|txt)$/i.test(f);
		const lines = t.split(/\r?\n/);
		// Whole private key blocks span lines.
		const pem = /-----BEGIN [A-Z ]*PRIVATE KEY-----/.exec(t);
		if (pem) secretHits.push(`${f} line ${t.slice(0, pem.index).split("\n").length}: looks like a private key.`);
		lines.forEach((line, i) => {
			for (const [re, what] of STRICT) if (re.test(line) && !/PRIVATE KEY-----/.test(line)) secretHits.push(`${f} line ${i + 1}: looks like ${what}.`);
			if (isDoc) return;
			if (/licenses\/verify/.test(line)) licenseCheckHint.push(`${f} line ${i + 1}: Gumroad licence key check`);
			const prev = lines[i - 1] ?? "";
			if (/\.openDevTools\(/.test(line) && !/dev|isPackaged|debug|NODE_ENV/i.test(`${prev} ${line}`.replace(/openDevTools/g, ""))) debugFlags.push(`${f} line ${i + 1}: opens the developer tools`);
			if (/\bdevTools\s*:\s*true\b/.test(line)) debugFlags.push(`${f} line ${i + 1}: devTools turned on`);
			if (/android:debuggable\s*=\s*"true"|\bdebuggable\s*=?\s*true\b/.test(line)) debugFlags.push(`${f} line ${i + 1}: debuggable build`);
			if (/(^|\/)settings\.py$/.test(f) && /^\s*DEBUG\s*=\s*True\b/.test(line)) debugFlags.push(`${f} line ${i + 1}: DEBUG = True`);
		});
	}

	// Tests
	let testScript: string | null = null;
	const pkgJson = files.find((f) => f.toLowerCase() === "package.json");
	if (pkgJson && texts[pkgJson]) {
		try {
			const t = (JSON.parse(texts[pkgJson]!) as { scripts?: Record<string, string> }).scripts?.test;
			if (t && !/no test specified/.test(t)) testScript = "npm test";
		} catch {
			/* not JSON */
		}
	}
	if (!testScript && framework.startsWith("flutter") && lower.some((f) => f.startsWith("test/"))) testScript = "flutter test";
	if (!testScript && lower.some((f) => /tests?\.csproj$/.test(f))) testScript = "dotnet test";
	if (!testScript && lower.some((f) => /(^|\/)(test_[^/]+|[^/]+_test)\.py$/.test(f))) testScript = "python -m pytest";
	if (!testScript && lower.includes("phpunit.xml")) testScript = "php artisan test";

	// Signing (Windows code signing config)
	const signing = lineIn(/certificateFile|certificateSubjectName|certificateSha1|signtoolOptions|azureSignOptions|certificateThumbprint|signingIdentity/i, Object.entries(texts).filter(([f]) => /(package\.json|electron-builder\.(json|ya?ml)|tauri\.conf\.json|forge\.config\.\w+)$/i.test(f)));

	// Dependency licences (code only; a lock file may be big)
	let deps: DepScan = { source: null, file: null, deps: [], ...licenseCommand(files) };
	const tryLock = async (name: string, parse: (t: string) => ReturnType<typeof parsePackageLock>, source: DepScan["source"]) => {
		const f = files.find((x) => x.toLowerCase() === name);
		if (!f) return false;
		const t = await reader.readText(f, MAX_CODE_BYTES);
		const d = t === null ? null : parse(t);
		if (!d) return false;
		deps = { source, file: f, deps: d, command: null, note: null };
		return true;
	};
	const sbom = ["bom.json", "sbom.json", ...files.filter((x) => !x.includes("/") && /\.cdx\.json$/i.test(x)).map((x) => x.toLowerCase())];
	(await tryLock("package-lock.json", parsePackageLock, "package-lock")) ||
		(await tryLock("licenses.json", parsePnpmLicenses, "pnpm-licenses")) ||
		(await tryLock("composer.lock", parseComposerLock, "composer-lock")) ||
		(await (async () => {
			for (const n of sbom) if (await tryLock(n, parseCycloneDx, "cyclonedx")) return true;
			return false;
		})());

	const fonts = files.filter((f) => /\.(ttf|otf|woff2?)$/i.test(f));
	return {
		framework,
		kind,
		files,
		secretNames: l.secretNames,
		secretHits: [...new Set(secretHits)],
		scanSkipped,
		unfilledDrafts,
		docs,
		version: versionOf(manifestTexts),
		updatePath: updater ? `package: ${updater}` : null,
		fonts,
		fontLicenses: files.filter((f) => /(^|\/)(ofl|licen[cs]e)[^/]*$/i.test(f) && fonts.some((x) => x.slice(0, x.lastIndexOf("/") + 1) === f.slice(0, f.lastIndexOf("/") + 1))),
		images: files.filter((f) => /\.(png|jpe?g|gif|svg|ico|webp|icns)$/i.test(f)).length,
		telemetry: shipped.filter((n) => TELEMETRY.test(n)),
		aiPackages: shipped.filter((n) => AI_PKGS.test(n)),
		licenseCheckHint: licenseCheckHint.slice(0, 5),
		debugFlags: [...new Set(debugFlags)],
		testScript,
		signing,
		deps,
	};
}
