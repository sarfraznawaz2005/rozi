import { z } from "zod";
import type { AppKind, Framework } from "./apptype";
import { classifyLicense, type DepScan } from "./licenses";

/**
 * The readiness checklist (TASK-175, PLAN section 7b). A pure function: folder facts, the owner's answers and outside
 * facts go in; 16 must-have areas come out. It is computed again at every Re-check, so an old Pass cannot stay.
 * - Each area has parts. Each part has ONE decider: code or the owner. The area status is its worst part.
 * - The AI never sets a status. Its opinion is shown in `aiNote` only.
 * - An owner answer counts only while the evidence it was given for is the same (a hash); new evidence asks again.
 * - Unknown is never Pass.
 */
export const Status = z.enum(["pass", "fail", "needs-owner", "unknown"]);
export type Status = z.infer<typeof Status>;
export const AREA_IDS = [
	"ownership",
	"third-party-licenses",
	"sale-license",
	"license-keys",
	"secrets",
	"builds",
	"install",
	"updates",
	"help",
	"privacy",
	"refund-terms",
	"quality",
	"store-fit",
	"payout",
	"quick-gate",
	"demand",
] as const;
export type AreaId = (typeof AREA_IDS)[number];

/** Every part id. A new part needs an id here, and the fix kit's route map must then cover it (type check). */
export const PART_IDS = [
	"own-made", "asset-licenses", "asset-rights",
	"deps-known", "deps-copyleft", "deps-unclear", "notices",
	"eula", "open-license-ok",
	"license-keys",
	"secret-values", "secret-files",
	"build-result",
	"install-doc", "installer", "install-tested", "smartscreen",
	"version", "changelog", "update-path",
	"readme", "faq", "uninstall", "support",
	"privacy-doc", "collects-nothing",
	"refund-rule",
	"debug-flags", "tests",
	"ai-tool", "not-ai-service", "policy",
	"payout",
	"quick", "not-quick-ok",
	"demand",
] as const;
export type PartId = (typeof PART_IDS)[number];

export const Part = z.object({
	id: z.enum(PART_IDS),
	label: z.string(),
	by: z.enum(["code", "owner"]),
	status: Status,
	evidence: z.array(z.string()),
	/** For owner parts: the question, the allowed answers and the hash of the evidence shown. */
	ask: z.object({ question: z.string(), options: z.array(z.object({ value: z.string(), label: z.string() })).nullable(), hash: z.string() }).nullable(),
	fix: z.string().nullable(),
});
export type Part = z.infer<typeof Part>;
export const Area = z.object({ id: z.enum(AREA_IDS), label: z.string(), status: Status, parts: z.array(Part), aiNote: z.string().nullable() });
export type Area = z.infer<typeof Area>;
export const Verdict = z.enum(["ready", "almost", "not-ready"]);
export type Verdict = z.infer<typeof Verdict>;

export interface FolderFacts {
	framework: Framework;
	kind: AppKind;
	files: string[];
	secretNames: string[];
	/** Strict-format secret hits in text files: "file line N: looks like ...". Never the value. */
	secretHits: string[];
	/** Text files Rozi did not read (caps or unreadable). Above 0, "nothing found" is not a Pass. */
	scanSkipped: string[];
	/** Files that still hold the fix kit's draft marker line. */
	unfilledDrafts: string[];
	docs: { readme: string | null; changelog: string | null; eula: string | null; license: string | null; licenseKind: "open-source" | "proprietary" | null; privacy: string | null; install: string | null; faq: string | null; uninstall: string | null; support: string | null; smartscreen: string | null; deploy: string | null };
	version: string | null;
	updatePath: string | null;
	fonts: string[];
	fontLicenses: string[];
	images: number;
	telemetry: string[];
	aiPackages: string[];
	licenseCheckHint: string[];
	debugFlags: string[];
	testScript: string | null;
	signing: string | null;
	deps: DepScan;
}
export interface BuildResult {
	kind: "folder" | "log";
	ok: boolean;
	artifacts: string[];
	installer: string[];
	evidence: string[];
	at: string;
}
export interface TestResult {
	ok: boolean;
	evidence: string[];
	at: string;
}
export interface Outside {
	/** The newest saved Policy Checker result for the Gumroad way, or null when none. Never started from here. */
	policy: { outcome: string; summary: string; at: string } | null;
	payout: { ok: boolean; reason: string };
	demand: { urls: string[] };
	build: BuildResult | null;
	tests: TestResult | null;
	/** Rozi wrote the third-party notices file for these deps. */
	notices: string | null;
}
export type Answers = Record<string, { value: string; hash: string }>;

const RANK: Record<Status, number> = { pass: 0, "needs-owner": 1, unknown: 2, fail: 3 };
export const worst = (s: Status[]): Status => s.reduce<Status>((a, b) => (RANK[b] > RANK[a] ? b : a), "pass");

/** A short stable hash of the evidence an owner answer is given for (FNV-1a, not for security). */
export function hashOf(v: unknown): string {
	const t = JSON.stringify(v);
	let h = 0x811c9dc5;
	for (let i = 0; i < t.length; i++) {
		h ^= t.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(16).padStart(8, "0");
}

/** Agent hours to fix a failed or unknown part (for the quick gate). Fixed numbers, not a guess per app. */
const HOURS: Record<string, number> = {
	"asset-licenses": 1,
	"deps-copyleft": 8,
	"deps-known": 1,
	notices: 0.5,
	eula: 1,
	"secret-values": 2,
	"build-result": 2,
	"install-doc": 1,
	installer: 4,
	smartscreen: 0.5,
	version: 0.5,
	changelog: 0.5,
	"update-path": 6,
	readme: 1,
	faq: 1,
	uninstall: 0.5,
	support: 0.5,
	"privacy-doc": 1,
	"debug-flags": 1,
	tests: 2,
	"ai-tool": 40,
	policy: 0,
	payout: 0,
	demand: 1,
};
export const QUICK_HOURS = 16;

const YES_NO = [
	{ value: "yes", label: "Yes" },
	{ value: "no", label: "No" },
];

export function computeChecklist(f: FolderFacts, answers: Answers, o: Outside, aiNotes: Partial<Record<AreaId, string>> = {}): { areas: Area[]; verdict: Verdict; hours: number } {
	const code = (id: PartId, label: string, status: Exclude<Status, "needs-owner">, evidence: string[], fix: string | null = null): Part => ({ id, label, by: "code", status, evidence, ask: null, fix: status === "pass" ? null : fix });
	const owner = (id: PartId, label: string, question: string, evidence: string[], options: { value: string; label: string }[] | null = YES_NO, good: (v: string) => boolean = (v) => v === "yes"): Part => {
		const hash = hashOf([id, evidence]);
		const a = answers[id];
		const status: Status = !a || a.hash !== hash ? "needs-owner" : good(a.value) ? "pass" : "fail";
		return { id, label, by: "owner", status, evidence: a && a.hash === hash ? [...evidence, `Your answer: ${a.value}`] : evidence, ask: { question, options, hash }, fix: null };
	};
	const desktop = f.kind === "desktop";
	const areas: Record<AreaId, Part[]> = {} as Record<AreaId, Part[]>;

	// 1. Ownership
	const fontsWithout = f.fonts.filter((font) => {
		const dir = font.includes("/") ? font.slice(0, font.lastIndexOf("/")) : "";
		return !f.fontLicenses.some((l) => (l.includes("/") ? l.slice(0, l.lastIndexOf("/")) : "") === dir);
	});
	areas.ownership = [
		owner("own-made", "You made the app or have the right to sell it", "Did you make this app yourself, or do you have the right to sell it? It has no copied paid code.", []),
		code("asset-licenses", "Font files have their licence next to them", fontsWithout.length ? "fail" : "pass", fontsWithout.length ? fontsWithout.slice(0, 10).map((x) => `${x}: no licence file in its folder`) : [f.fonts.length ? `${f.fonts.length} font file(s), each with a licence file` : "No font files"], "Add each font's licence file (for example OFL.txt) next to it, or remove the font."),
		owner("asset-rights", "Images and icons are yours or licensed", "Are all images and icons in the app yours, or licensed for a paid app?", [`${f.images} image file(s) in the folder`]),
	];

	// 2. Third-party licences
	const shipped = f.deps.deps.filter((d) => !d.dev);
	const strong = shipped.filter((d) => classifyLicense(d.license) === "strong-copyleft");
	const unclear = shipped.filter((d) => classifyLicense(d.license) === "unclear");
	const depParts: Part[] = [];
	if (!f.deps.source) depParts.push(code("deps-known", "Dependency licences are known", "unknown", [f.deps.note ?? "No lock file Rozi can read.", ...(f.deps.command ? [`Run in the app folder: ${f.deps.command}`] : [])], "Make a lock file Rozi can read, then press Re-check."));
	else {
		depParts.push(code("deps-known", "Dependency licences are known", "pass", [`${f.deps.deps.length} package(s) read from ${f.deps.file}`], ""));
		depParts.push(code("deps-copyleft", "No GPL or AGPL package in the shipped app", strong.length ? "fail" : "pass", strong.length ? strong.slice(0, 15).map((d) => `${d.name}@${d.version ?? "?"}: ${d.license}`) : [`${shipped.length} shipped package(s) read from ${f.deps.file}; ${f.deps.deps.length - shipped.length} dev-only package(s) not counted`], "GPL and AGPL code may not be sold closed-source. Replace these packages, or sell the app as open source."));
		if (unclear.length) depParts.push(owner("deps-unclear", "Packages with an unclear licence are checked by you", "These packages have no clear licence. Did you check each one, and may you ship it in a paid app?", unclear.slice(0, 20).map((d) => `${d.name}@${d.version ?? "?"}: ${d.license ?? "no licence given"}`)));
		depParts.push(code("notices", "Third-party notices file made", o.notices ? "pass" : "fail", o.notices ? [o.notices] : ["Not made yet"], "Press Re-check: Rozi writes it in its own Projects folder."));
	}
	areas["third-party-licenses"] = depParts;

	// 3. Sale licence
	const saleParts: Part[] = [];
	if (f.docs.eula || f.docs.licenseKind === "proprietary") saleParts.push(code("eula", "An end-user licence (EULA) is in the app", "pass", [f.docs.eula ?? f.docs.license!]));
	else if (f.docs.licenseKind === "open-source")
		saleParts.push(owner("open-license-ok", "Selling under an open-source licence is your choice", `${f.docs.license} is an open-source licence: buyers may copy and share the app. Do you want to sell it that way?`, [f.docs.license!]));
	else saleParts.push(code("eula", "An end-user licence (EULA) is in the app", "fail", ["No EULA or licence file found"], "Add an end-user licence. Rozi drafts a template in a later step (not legal advice)."));
	areas["sale-license"] = saleParts;

	// 4. Licence keys
	areas["license-keys"] = [
		owner(
			"license-keys",
			"A plan to stop free sharing",
			"How do you stop free sharing? Gumroad gives each buyer a licence key that the app can check (POST https://api.gumroad.com/v2/licenses/verify, no token needed). Or you accept no check.",
			f.licenseCheckHint.length ? f.licenseCheckHint : ["No licence key check found in the code"],
			[
				{ value: "gumroad-check", label: "The app checks the Gumroad licence key" },
				{ value: "no-check", label: "No check: I accept that it can be shared" },
			],
			// "The app checks the key" passes only when code finds the check (PLAN 7b: code decides what it can see).
			(v) => v === "no-check" || (v === "gumroad-check" && f.licenseCheckHint.length > 0),
		),
	];
	{
		const lk = areas["license-keys"][0]!;
		if (lk.status === "fail" && answers["license-keys"]?.value === "gumroad-check") lk.fix = "You chose the Gumroad licence key check, but Rozi found no check in the code (a call to licenses/verify). Add it with the fix kit, then press Re-check.";
	}

	// 5. Secrets
	areas.secrets = [
		code("secret-values", "No keys or passwords in the app's files", f.secretHits.length ? "fail" : f.scanSkipped.length ? "unknown" : "pass", f.secretHits.length ? f.secretHits.slice(0, 15) : f.scanSkipped.length ? [`Rozi did not read ${f.scanSkipped.length} text file(s), for example ${f.scanSkipped.slice(0, 3).join(", ")}`] : ["No key or password formats found in the text files Rozi read"], "Move these values out of the code (for example to a setting the user enters) and change the keys, since they were in the files."),
		...(f.secretNames.length ? [owner("secret-files", "Secret files stay out of the shipped app", "Rozi did not open these files. Are they left out of the app you ship (for example by your build's file list)?", f.secretNames.slice(0, 20))] : []),
	];

	// 6. Builds (the owner builds; code reads the result)
	areas.builds = [
		o.build
			? code("build-result", "A clean build works", o.build.ok ? "pass" : "fail", o.build.evidence, "Fix the errors in the log, build again, then give Rozi the new output folder or log.")
			: code("build-result", "A clean build works", "unknown", ["Not checked yet. Run the build steps, then pick the output folder or paste the log."], "Run the build steps shown below."),
	];

	// 7. Install
	const installParts: Part[] = [code("install-doc", "Install steps are written down", f.docs.install ? "pass" : "fail", [f.docs.install ?? "No install guide found (an INSTALL file or an Install heading in the README)"], "Add install steps for buyers.")];
	if (f.kind !== "web") installParts.push(o.build ? code("installer", "The build makes an installer or package", o.build.installer.length ? "pass" : "fail", o.build.installer.length ? o.build.installer.slice(0, 5) : ["No installer or package in the build output"], "Make the build produce an installer (.exe or .msi setup, .apk or .aab).") : code("installer", "The build makes an installer or package", "unknown", ["Not checked yet: give Rozi the build output folder."]));
	installParts.push(owner("install-tested", "You tested the install", "Did you install the built app on a PC or phone where it was not installed before, and did it start?", o.build ? [`Build checked ${o.build.at.slice(0, 10)}`] : ["No build checked yet"]));
	if (desktop && !f.signing)
		installParts.push(code("smartscreen", "The help says unsigned Windows apps show a SmartScreen warning", f.docs.smartscreen ? "pass" : "fail", [f.docs.smartscreen ?? "The app is not signed and the help does not mention SmartScreen"], 'Add a note: "Windows may show a SmartScreen warning. Click More info, then Run anyway."'));
	areas.install = installParts;

	// 8. Updates
	const mobile = f.kind === "mobile";
	areas.updates = [
		code("version", "A version number", f.version ? "pass" : "fail", [f.version ? `Version ${f.version}` : "No version found in the manifests"], "Add a version number to the app's manifest."),
		code("changelog", "A changelog", f.docs.changelog ? "pass" : "fail", [f.docs.changelog ?? "No CHANGELOG file found"], "Add a CHANGELOG.md with the changes per version."),
		code(
			"update-path",
			"An update path",
			mobile || f.updatePath || (f.kind === "web" && f.docs.deploy) ? "pass" : "fail",
			[mobile ? "Mobile apps update through their store" : (f.updatePath ?? (f.kind === "web" ? (f.docs.deploy ?? "No deploy steps found") : "No updater found (for example electron-updater or the Tauri updater)"))],
			f.kind === "web" ? "Write the deploy steps for a new version." : "Add an updater, or write how buyers get a new version.",
		),
	];

	// 9. Help
	areas.help = [
		f.unfilledDrafts.length
			? code("readme", "README or user guide", "fail", [`Rozi drafts not filled in yet: ${f.unfilledDrafts.slice(0, 8).join(", ")}`], "Fill in each draft and delete its ROZI-DRAFT line, or remove the draft from the app.")
			: code("readme", "README or user guide", f.docs.readme ? "pass" : "fail", [f.docs.readme ?? "No README found"], "Add a README with what the app does and how to use it."),
		code("faq", "FAQ", f.docs.faq ? "pass" : "fail", [f.docs.faq ?? "No FAQ found (a FAQ file or heading)"], "Add a short FAQ."),
		code("uninstall", "Uninstall steps", f.docs.uninstall || f.kind === "web" ? "pass" : "fail", [f.docs.uninstall ?? (f.kind === "web" ? "Not needed for a web app" : "No uninstall steps found")], "Add uninstall steps."),
		code("support", "A support contact", f.docs.support ? "pass" : "fail", [f.docs.support ?? "No support email or link found in the docs"], "Add a support email or link to the README."),
	];

	// 10. Privacy
	areas.privacy = f.docs.privacy
		? [code("privacy-doc", "A privacy policy", "pass", [f.docs.privacy])]
		: f.telemetry.length
			? [code("privacy-doc", "A privacy policy", "fail", [`Data or error reporting packages: ${f.telemetry.join(", ")}`, "No privacy policy found"], "Add a privacy policy that says what is collected and why, or remove the tracking.")]
			: [owner("collects-nothing", "The app collects no personal data", "Rozi found no tracking package and no privacy policy. Is it true that the app collects and sends no personal data?", ["No tracking package found", "No privacy policy found"])];

	// 11. Refund and terms
	areas["refund-terms"] = [
		owner("refund-rule", "A refund rule and sale terms", "Which refund rule do you give buyers? It must match Gumroad's rules.", [], [
			{ value: "30-days", label: "Refund within 30 days, no questions" },
			{ value: "14-days", label: "Refund within 14 days" },
			{ value: "case-by-case", label: "Refunds case by case (said on the product page)" },
		], (v) => ["30-days", "14-days", "case-by-case"].includes(v)),
	];

	// 12. Quality
	areas.quality = [
		code("debug-flags", "No debug flags or dev servers in the shipped build", f.debugFlags.length ? "fail" : f.scanSkipped.length ? "unknown" : "pass", f.debugFlags.length ? f.debugFlags.slice(0, 10) : f.scanSkipped.length ? [`Rozi did not read ${f.scanSkipped.length} text file(s), for example ${f.scanSkipped.slice(0, 3).join(", ")}`] : ["No debug flags or dev server addresses found"], "Turn these off for the shipped build."),
		f.testScript
			? o.tests
				? code("tests", "Tests pass", o.tests.ok ? "pass" : "fail", o.tests.evidence, "Fix the failing tests, run them again and paste the new output.")
				: code("tests", "Tests pass", "unknown", [`Test command found: ${f.testScript}. Run it and paste the output.`], "Run the tests and paste the output.")
			: code("tests", "Tests pass", "pass", ["No test command found, so there are no tests to pass"]),
	];

	// 13. Store fit (Gumroad)
	areas["store-fit"] = [
		code("ai-tool", "Not an AI tool or chatbot (Gumroad prohibited item 2)", f.aiPackages.length ? "fail" : "pass", f.aiPackages.length ? [`AI packages: ${f.aiPackages.join(", ")}`, 'Gumroad bans "selling access to AI tools, chatbots, image or content generation services"'] : ["No AI service package found"], "Gumroad bans AI tools and chatbots. Sell it on another store, or remove the AI part."),
		...(f.aiPackages.length ? [] : [owner("not-ai-service", "It does not sell access to an AI service", "Does the app work without selling access to an AI tool, chatbot or AI generation service?", [])]),
		o.policy
			? code("policy", "Gumroad's rules were checked by the Policy Checker", o.policy.outcome === "blocked" ? "fail" : o.policy.outcome === "same" ? "pass" : "unknown", [`${o.policy.at.slice(0, 10)}: ${o.policy.outcome}. ${o.policy.summary}`.slice(0, 300)], "Read the Policy Checker's result on the Earning Ways page.")
			: code("policy", "Gumroad's rules were checked by the Policy Checker", "unknown", ["No Policy Checker result for Gumroad yet"], 'On Earning Ways, open Gumroad and press "Ask the Policy Checker".'),
	];

	// 14. Payout
	areas.payout = [code("payout", "Gumroad pays out in your country", o.payout.ok ? "pass" : "fail", [o.payout.reason], "See the Gumroad way on Earning Ways.")];

	// 15. Demand
	const urls = [...new Set(o.demand.urls)];
	areas.demand = [code("demand", "3 or more similar paid apps or real asks, with links", urls.length >= 3 ? "pass" : "fail", urls.length ? urls.slice(0, 10) : ["No links yet"], "Add links to similar paid apps or real asks (Demand page or a pasted page), then link 3 here.")];

	// 16. Quick gate: hours to fix what is not Pass yet (code parts only).
	const open = Object.values(areas)
		.flat()
		.filter((p) => p.by === "code" && p.status !== "pass");
	const hours = open.reduce((n, p) => n + (HOURS[p.id] ?? 1), 0);
	areas["quick-gate"] =
		hours > QUICK_HOURS
			? [owner("not-quick-ok", "Fixes fit the quick earning gate", `The fixes need about ${hours} hours of agent work (more than 2 days), so this is not quick. Do you still want to go on?`, [`${open.length} open part(s): ${open.map((p) => p.id).join(", ")}`])]
			: [code("quick", "Fixes fit the quick earning gate", "pass", [`About ${hours} hour(s) of agent work left (limit ${QUICK_HOURS})`])];

	const LABEL: Record<AreaId, string> = {
		ownership: "Ownership",
		"third-party-licenses": "Third-party licences",
		"sale-license": "Sale licence",
		"license-keys": "Licence keys",
		secrets: "Secrets",
		builds: "Builds",
		install: "Install",
		updates: "Updates",
		help: "Help",
		privacy: "Privacy",
		"refund-terms": "Refund and terms",
		quality: "Quality",
		"store-fit": "Store fit",
		payout: "Payout",
		"quick-gate": "Quick gate",
		demand: "Demand",
	};
	const list: Area[] = AREA_IDS.map((id) => ({ id, label: LABEL[id], status: worst(areas[id].map((p) => p.status)), parts: areas[id], aiNote: aiNotes[id] ?? null }));
	const parts = list.flatMap((a) => a.parts);
	const verdict: Verdict = parts.every((p) => p.status === "pass") ? "ready" : parts.every((p) => p.status === "pass" || (p.by === "owner" && p.status === "needs-owner")) ? "almost" : "not-ready";
	return { areas: list, verdict, hours };
}

/** Exact build and install steps per app type (TASK-177). The owner runs them; Rozi never does. */
export const BUILD_STEPS: Record<Framework, { steps: string[]; output: string }> = {
	electron: { steps: ["npm ci", "npm run build", "npx electron-builder --win"], output: "The dist or release folder (it holds the setup .exe)." },
	tauri: { steps: ["npm ci", "npm run tauri build"], output: "src-tauri/target/release/bundle (the .msi or setup .exe)." },
	neutralino: { steps: ["neu update", "neu build --release"], output: "The dist folder." },
	"dotnet-wpf": { steps: ["dotnet restore", "dotnet publish -c Release -r win-x64 --self-contained true"], output: "bin/Release/<version>/win-x64/publish." },
	"dotnet-winforms": { steps: ["dotnet restore", "dotnet publish -c Release -r win-x64 --self-contained true"], output: "bin/Release/<version>/win-x64/publish." },
	qt: { steps: ["cmake -B build -DCMAKE_BUILD_TYPE=Release", "cmake --build build --config Release", "windeployqt build/Release/<app>.exe"], output: "build/Release." },
	"flutter-desktop": { steps: ["flutter pub get", "flutter build windows --release"], output: "build/windows/x64/runner/Release." },
	pyinstaller: { steps: ["python -m pip install -r requirements.txt", "pyinstaller <app>.spec"], output: "The dist folder." },
	expo: { steps: ["npm ci", "npx expo prebuild", "cd android && gradlew assembleRelease"], output: "android/app/build/outputs/apk/release (the .apk)." },
	"react-native": { steps: ["npm ci", "cd android && gradlew bundleRelease"], output: "android/app/build/outputs/bundle/release (the .aab)." },
	"flutter-mobile": { steps: ["flutter pub get", "flutter build apk --release"], output: "build/app/outputs/flutter-apk (the .apk)." },
	"android-gradle": { steps: ["gradlew assembleRelease"], output: "app/build/outputs/apk/release (the .apk)." },
	xcode: { steps: ["Open the project in Xcode on a Mac", "Product > Archive"], output: "The exported .ipa folder." },
	"web-framework": { steps: ["npm ci", "npm run build"], output: "The build output folder (dist, build or .next)." },
	laravel: { steps: ["composer install --no-dev --optimize-autoloader", "npm ci", "npm run build"], output: "public/build, or paste the log." },
	"php-composer": { steps: ["composer install --no-dev --optimize-autoloader"], output: "Paste the log." },
	"static-html": { steps: ["No build step. Open index.html in a browser and check each page."], output: "The app folder itself." },
};
