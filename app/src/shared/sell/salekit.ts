import type { Area, FolderFacts, Part, PartId } from "./checklist";
import { FRAMEWORK_LABEL } from "./apptype";

/**
 * The fix kit (TASK-178, PLAN section 7b step 4). Pure code: templates filled with facts that code found and the App
 * Inspector's cited features. No AI call. Rozi writes the files only to `projects/<slug>/sale-kit/`; the owner reads
 * them, fills the [brackets] and copies them in. Code changes come as patch files that only ADD new files (no line of
 * the owner's code is copied into Rozi's folder). Big code changes go to a fix brief instead (TASK-187).
 */

/** Every draft holds this line. Re-check does not count a doc that still holds it (facts.ts). */
export const DRAFT_MARKER = "ROZI-DRAFT";
const MARK = `${DRAFT_MARKER}: Rozi wrote this draft. Fill in every [bracket], read every line, then delete this line.`;

export type Route =
	| { kind: "draft"; file: string }
	/** A code change: a patch when the change is small, a fix brief when it is big (sizeRoute decides). */
	| { kind: "code"; hours: number }
	| { kind: "step"; text: string };

type Ctx = { f: FolderFacts; p: Part };
const step = (text: string): Route => ({ kind: "step", text });
const ev = (p: Part, n = 5) => p.evidence.slice(0, n).join("; ");
const answerIt = "Answer the question on the Sell My App page.";

/** One route for each part. A part id with no route here fails the type check. */
export const ROUTES: Record<PartId, (c: Ctx) => Route> = {
	"own-made": () => step(answerIt),
	"asset-licenses": ({ p }) => step(`Put the licence file of each font next to it, or replace the font with one you have a licence for (${ev(p)}).`),
	"asset-rights": () => step(answerIt),
	"deps-known": ({ f }) => step(f.deps.command ? `Run \`${f.deps.command}\` in the app folder, then press Re-check. ${f.deps.note ?? ""}`.trim() : (f.deps.note ?? "Check the licences of the packages yourself.")),
	"deps-copyleft": () => ({ kind: "code", hours: 8 }),
	"deps-unclear": ({ p }) => step(`Read the licence of each package and answer the question (${ev(p)}).`),
	notices: () => ({ kind: "draft", file: "THIRD-PARTY-NOTICES.txt" }),
	eula: () => ({ kind: "draft", file: "EULA.txt" }),
	"open-license-ok": () => step(answerIt),
	"license-keys": ({ p }) => (p.status === "fail" ? { kind: "code", hours: 4 } : step(answerIt)),
	"secret-values": ({ p }) => step(`Move each value out of the code (for example into a setting the user types in), then make new keys: the old ones were in the files. Where: ${ev(p, 10)}. Rozi does not show the values.`),
	"secret-files": () => step("Make sure your build leaves these files out, then answer the question."),
	"build-result": () => step("Run the build steps on the Sell My App page, then pick the output folder or paste the log."),
	"install-doc": () => ({ kind: "draft", file: "INSTALL.md" }),
	installer: () => step("Build the installer (see the build steps), then pick the output folder again."),
	"install-tested": () => step("Install the built app on a PC or phone where it was not installed before, then answer the question."),
	smartscreen: () => ({ kind: "draft", file: "INSTALL.md" }),
	version: () => step("Put a version number in the app's manifest (for example \"version\": \"1.0.0\" in package.json)."),
	changelog: () => ({ kind: "draft", file: "CHANGELOG.md" }),
	"update-path": ({ f }) => (f.kind === "web" ? { kind: "draft", file: "DEPLOY.md" } : { kind: "code", hours: 6 }),
	readme: () => ({ kind: "draft", file: "README.md" }),
	faq: () => ({ kind: "draft", file: "FAQ.md" }),
	uninstall: () => ({ kind: "draft", file: "UNINSTALL.md" }),
	support: ({ f }) => (f.docs.readme ? step(`Add a support email or link to ${f.docs.readme}, for example under a "Support" heading.`) : { kind: "draft", file: "README.md" }),
	"privacy-doc": () => ({ kind: "draft", file: "PRIVACY.md" }),
	"collects-nothing": () => step(answerIt),
	"refund-rule": () => ({ kind: "draft", file: "REFUND.md" }),
	"debug-flags": ({ p }) => step(`Turn these off for the shipped build, for example only when the app is not packaged: ${ev(p, 10)}.`),
	tests: ({ p }) => step(`Fix the tests, run them again and paste the output (${ev(p, 3)}).`),
	"ai-tool": () => step("Gumroad does not allow selling access to AI tools or chatbots. Sell it somewhere else, or remove the AI service from the app."),
	"not-ai-service": () => step(answerIt),
	policy: () => step('On Earning Ways, open Gumroad and press "Ask the Policy Checker", then press Re-check.'),
	payout: () => step("Check your payout settings on the Earning Ways page."),
	quick: () => step("Fewer open parts make this quick again."),
	"not-quick-ok": () => step(answerIt),
	demand: () => step("Save 3 or more pages of similar paid apps or real asks on the Demand page, then link them here."),
};

/** Patches only for Electron (JavaScript or TypeScript), and only while all code changes together fit 8 hours. */
export const PATCH_HOURS = 8;
export type CodeRoute = { route: "patch" | "brief" | null; parts: PartId[]; hours: number };
export function sizeRoute(f: FolderFacts, open: Part[]): CodeRoute {
	const code = open.map((p) => ({ p, r: ROUTES[p.id]({ f, p }) })).filter((x) => x.r.kind === "code");
	const hours = code.reduce((n, x) => n + (x.r.kind === "code" ? x.r.hours : 0), 0);
	const parts = code.map((x) => x.p.id);
	if (!parts.length) return { route: null, parts, hours };
	const patchable = f.framework === "electron" && parts.every((id) => id === "license-keys" || id === "update-path");
	return { route: patchable && hours <= PATCH_HOURS ? "patch" : "brief", parts, hours };
}

/** Text from the Inspector or the folder, kept on one line and unable to make Markdown headings or code. */
const one = (s: string) => s.replace(/\r?\n+/g, " ").replace(/^#+\s*/, "").replace(/```/g, "'''").replace(/[<>]/g, "").trim();

export interface KitInput {
	appName: string;
	facts: FolderFacts;
	areas: Area[];
	summary: string | null;
	features: string[];
	refund: string | null;
	/** "ts", "esm" or "cjs": how a new code file is written. */
	codeStyle: "ts" | "esm" | "cjs";
	notices: string | null;
}
export interface KitFile {
	path: string;
	content: string;
	kind: "draft" | "patch" | "guide" | "list";
	parts: PartId[];
}

function newFilePatch(path: string, content: string): string {
	const lines = content.replace(/\n$/, "").split("\n");
	return [`diff --git a/${path} b/${path}`, "new file mode 100644", "--- /dev/null", `+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`), ""].join("\n");
}

function licenseCode(style: KitInput["codeStyle"]): string {
	const body = [
		`// ${MARK}`,
		"// Checks a Gumroad licence key (POST https://api.gumroad.com/v2/licenses/verify, no token needed).",
		"// Put your product id below. Call checkGumroadLicense(key) when the buyer types the key, and keep the app locked until it says ok.",
		`const PRODUCT_ID = "[your Gumroad product id]";`,
		"",
		`${style === "cjs" ? "async function" : "export async function"} checkGumroadLicense(licenseKey${style === "ts" ? ": string" : ""})${style === "ts" ? ": Promise<{ ok: boolean; message: string }>" : ""} {`,
		`	const body = new URLSearchParams({ product_id: PRODUCT_ID, license_key: String(licenseKey).trim(), increment_uses_count: "false" });`,
		"	try {",
		`		const res = await fetch("https://api.gumroad.com/v2/licenses/verify", { method: "POST", body });`,
		`		const data${style === "ts" ? ": { success?: boolean; message?: string }" : ""} = await res.json();`,
		`		if (data.success === true) return { ok: true, message: "Licence key accepted." };`,
		`		return { ok: false, message: data.message || "Licence key not accepted." };`,
		"	} catch {",
		`		return { ok: false, message: "Could not reach Gumroad. Check the internet connection and try again." };`,
		"	}",
		"}",
		...(style === "cjs" ? ["", "module.exports = { checkGumroadLicense };"] : []),
		"",
	];
	return body.join("\n");
}

function updaterCode(style: KitInput["codeStyle"]): string {
	const imp = style === "cjs" ? `const { autoUpdater } = require("electron-updater");` : `import { autoUpdater } from "electron-updater";`;
	return [
		`// ${MARK}`,
		"// Checks for a new version at start and tells the user. Needs the electron-updater package and a publish setting.",
		imp,
		"",
		`${style === "cjs" ? "function" : "export function"} startUpdates()${style === "ts" ? ": void" : ""} {`,
		"	// Newer electron-updater versions refuse to check until this is set: send none of the app's headers to other sites.",
		"	Object.assign(autoUpdater, { crossOriginHeaders: () => [] });",
		`	autoUpdater.checkForUpdatesAndNotify().catch((e${style === "ts" ? ": unknown" : ""}) => console.warn("Update check failed:", e));`,
		"}",
		...(style === "cjs" ? ["", "module.exports = { startUpdates };"] : []),
		"",
	].join("\n");
}

/** The kit for every part that is not Pass. Returns the files and the code route (patch or brief). */
export function makeSaleKit(i: KitInput): { files: KitFile[]; code: CodeRoute; steps: { part: PartId; text: string }[] } {
	const f = i.facts;
	const name = one(i.appName) || "the app";
	const open = i.areas.flatMap((a) => a.parts).filter((p) => p.status !== "pass");
	const files = new Map<string, KitFile>();
	const add = (path: string, kind: KitFile["kind"], part: PartId | null, content: () => string) => {
		const had = files.get(path);
		if (had) {
			if (part && !had.parts.includes(part)) had.parts.push(part);
			return;
		}
		files.set(path, { path, kind, parts: part ? [part] : [], content: content() });
	};
	const version = f.version ?? "1.0.0";
	const desktop = f.kind === "desktop";
	const type = f.framework ? FRAMEWORK_LABEL[f.framework] : "app";
	const features = i.features.map(one).filter(Boolean);
	const featureLines = features.length ? features.map((x) => `- ${x}`).join("\n") : "- [List what the app does]";
	const smart = desktop && !f.signing ? "\n## Windows SmartScreen\n\nThe app is not signed with a code signing certificate, so Windows may show \"Windows protected your PC\" the first time. Click **More info**, then **Run anyway**. This is normal for apps from small sellers.\n" : "";
	const installSteps =
		f.kind === "desktop"
			? `1. Download the setup file from your purchase email or your Gumroad library.\n2. Double-click it and follow the steps.\n3. Open ${name} from the Start menu.\n`
			: f.kind === "mobile"
				? `1. Open the store link from your purchase email: [store link].\n2. Install the app.\n`
				: `1. [Your host or server, for example a shared host with PHP or a Node host.]\n2. Upload the files and set the settings in [settings file].\n3. Open [your web address] in a browser.\n`;
	const refundText =
		i.refund === "30-days"
			? "You can ask for a full refund within 30 days of purchase."
			: i.refund === "14-days"
				? "You can ask for a full refund within 14 days of purchase."
				: i.refund === "case-by-case"
					? "Write to us if the app does not work for you. We look at each refund request one by one."
					: "[Your refund rule. It must match Gumroad's rules.]";
	const licenseFaq = open.some((p) => p.id === "license-keys") || f.licenseCheckHint.length ? `\n## Where is my licence key?\n\nIn your purchase email and in your Gumroad library. Type it in when ${name} asks for it.\n` : "";

	for (const p of open) {
		const r = ROUTES[p.id]({ f, p });
		if (r.kind !== "draft") continue;
		switch (r.file) {
			case "THIRD-PARTY-NOTICES.txt":
				if (i.notices) add(r.file, "draft", p.id, () => i.notices!);
				break;
			case "EULA.txt":
				add(r.file, "draft", p.id, () =>
					[
						`${MARK} This is a template, not legal advice.`,
						"",
						`END-USER LICENCE AGREEMENT for ${name}`,
						"",
						`1. Licence. [Your name or company] ("the seller") gives you, the buyer, the right to install and use ${name} on [number] computer(s) for your own use or your work.`,
						"2. You may not sell, rent, share or give away copies of the app or its licence key, or remove this licence.",
						"3. The seller keeps all rights in the app. Parts made by others are used under their own licences (see THIRD-PARTY-NOTICES.txt).",
						"4. Updates: [how buyers get new versions, and for how long].",
						"5. Refunds: see REFUND.md and the store page.",
						'6. No warranty: the app is given "as is". [Check this part with the law of your country.]',
						"7. Limit of liability: [check this part with the law of your country].",
						"8. Contact: [your support email or link].",
						"",
					].join("\r\n"),
				);
				break;
			case "README.md":
				add(r.file, "draft", p.id, () => `<!-- ${MARK} -->\n# ${name}\n\n${i.summary ? one(i.summary) : "[One or two lines: what the app does and for whom.]"}\n\n## What it does\n\n${featureLines}\n\n## Install\n\nSee INSTALL.md.\n\n## Help\n\nSee FAQ.md. To remove the app, see UNINSTALL.md.\n\n## Support\n\nWrite to [your support email or link].\n\nVersion ${version}.\n`);
				break;
			case "INSTALL.md":
				add(r.file, "draft", p.id, () => `<!-- ${MARK} -->\n# Install ${name}\n\n## Needs\n\n- [System needs, for example Windows 10 or 11, 64-bit]\n\n## Steps\n\n${installSteps}${smart}`);
				break;
			case "FAQ.md":
				add(r.file, "draft", p.id, () => `<!-- ${MARK} -->\n# ${name}: questions and answers\n\n## How do I install it?\n\nSee INSTALL.md.\n${licenseFaq}\n## Does it need the internet?\n\n[Yes or no, and for what.]\n\n## How do I get a new version?\n\n[How updates come.]\n\n## Can I get a refund?\n\n${refundText} See REFUND.md.\n\n## How do I get help?\n\nWrite to [your support email or link].\n`);
				break;
			case "UNINSTALL.md":
				add(r.file, "draft", p.id, () =>
					`<!-- ${MARK} -->\n# Remove ${name}\n\n${desktop ? `1. Open Windows Settings, then Apps, then Installed apps.\n2. Find ${name}, click the three dots, then Uninstall.\n3. [Say where the app keeps user data, and if the buyer must delete it by hand.]\n` : f.kind === "mobile" ? `Press and hold the ${name} icon, then pick Uninstall (Android) or Remove App (iPhone).\n` : "[Say how to take the site down and delete its data.]\n"}`,
				);
				break;
			case "CHANGELOG.md":
				add(r.file, "draft", p.id, () => `<!-- ${MARK} -->\n# Changelog\n\n## ${version} - [date]\n\nFirst version for sale.\n\n${featureLines}\n`);
				break;
			case "PRIVACY.md":
				add(r.file, "draft", p.id, () =>
					`<!-- ${MARK} -->\n# Privacy policy for ${name}\n\n${f.telemetry.length ? `${name} uses these packages that can send data: ${f.telemetry.map(one).join(", ")}.\n\n- What they send: [list it]\n- Why: [say why]\n- How to turn it off: [say how, or remove the packages]\n` : `${name} keeps your data on your device. It sends nothing to the seller or to others. [Check that this is true before you sell.]\n`}\n## Contact\n\n[your support email or link]\n`,
				);
				break;
			case "DEPLOY.md":
				add(r.file, "draft", p.id, () => `<!-- ${MARK} -->\n# Deploy a new version of ${name}\n\n1. Change the version number and add a line to CHANGELOG.md.\n2. Build: ${type} build steps from the Sell My App page.\n3. Upload the new files to [your host] the same way as the first time.\n4. [Say what buyers must do, if anything.]\n`);
				break;
			case "REFUND.md":
				add(r.file, "draft", p.id, () => `<!-- ${MARK} -->\n# Refunds and terms for ${name}\n\n${refundText}\n\nTo ask for a refund, write to [your support email or link] with your purchase email.\n\nThe licence in EULA.txt applies to every copy.\n`);
				break;
		}
	}

	const code = sizeRoute(f, open);
	if (code.route === "patch") {
		const ext = i.codeStyle === "ts" ? "ts" : i.codeStyle === "esm" ? "mjs" : "cjs";
		if (code.parts.includes("license-keys")) {
			const path = `rozi-fix/gumroad-license.${ext}`;
			add("patches/gumroad-license.patch", "patch", "license-keys", () => newFilePatch(path, licenseCode(i.codeStyle)));
			add("patches/LICENSE-KEY-STEPS.md", "guide", "license-keys", () => `<!-- ${MARK} -->\n# Add the Gumroad licence key check\n\nRozi does not run or apply this. You do, and you test it.\n\n1. In the app folder, run \`git apply --check "<path to>/patches/gumroad-license.patch"\`, then \`git apply\` with the same path. It only adds the new file \`${path}\`.\n2. Put your Gumroad product id in that file (Gumroad, your product, the licence key part).\n3. Add a screen or box where the buyer types the key. Call \`checkGumroadLicense(key)\` and keep the app locked until it says ok. Save the key so the buyer types it only once.\n4. Test with a real key from a test purchase and with a wrong key.\n5. Press Re-check on Sell My App.\n`);
		}
		if (code.parts.includes("update-path")) {
			const path = `rozi-fix/updater.${ext}`;
			add("patches/updater.patch", "patch", "update-path", () => newFilePatch(path, updaterCode(i.codeStyle)));
			add("patches/UPDATER-STEPS.md", "guide", "update-path", () => `<!-- ${MARK} -->\n# Add updates with electron-updater\n\nRozi does not run or apply this. You do, and you test it.\n\n1. In the app folder, run \`git apply --check "<path to>/patches/updater.patch"\`, then \`git apply\` with the same path. It only adds \`${path}\`.\n2. Run \`npm install electron-updater\` (MIT licence). Use the version your electron-builder asks for: the build stops and says so when it does not match.\n3. Add a \`publish\` setting to your electron-builder config: [where you upload new versions].\n4. In the main process, after the app is ready and only when \`app.isPackaged\`, call \`startUpdates()\`.\n5. Build two versions and test that the old one finds the new one.\n6. Press Re-check on Sell My App.\n`);
		}
	}

	const steps: { part: PartId; text: string }[] = [];
	const rows = open.map((p) => {
		const r = ROUTES[p.id]({ f, p });
		const area = i.areas.find((a) => a.parts.includes(p))!.label;
		let made: string;
		if (r.kind === "draft") made = files.has(r.file) ? `Draft: ${r.file}` : `Press Re-check first (${r.file} is made from it)`;
		else if (r.kind === "code") made = code.route === "patch" ? `Patch: see the patches folder` : `Too big for a patch (about ${code.hours} hours of code work): use a fix brief`;
		else {
			made = `Your step: ${r.text}`;
			steps.push({ part: p.id, text: r.text });
		}
		return `| ${one(area)} | ${one(p.label)} | ${p.status} | ${one(made).replace(/\|/g, "/")} |`;
	});
	add("FIX-LIST.md", "list", null, () => `<!-- ${MARK} -->\n# Fix list for ${name}\n\nEvery part that is not Pass yet, and what Rozi made for it. Rozi did not change your app folder.\nCopy a draft into the app only after you filled it in and deleted its ${DRAFT_MARKER} line; Re-check does not count a draft that still has it.\n\n| Area | Part | Status | What to do |\n|---|---|---|---|\n${rows.join("\n")}\n`);
	return { files: [...files.values()], code, steps };
}
