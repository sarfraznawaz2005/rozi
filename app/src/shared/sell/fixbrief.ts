import { BRIEF_FILES, type BriefFile, SAFETY_RULES } from "../builds/build";
import { classifyLicense } from "./licenses";
import type { Framework } from "./apptype";
import { FRAMEWORK_LABEL } from "./apptype";
import type { FolderFacts, Part, PartId } from "./checklist";

/**
 * The fix brief (TASK-187, PLAN 7c "A fix brief is the same format with only the gaps"). Pure code, no AI: each big
 * code gap from the checklist becomes tasks with criteria and a test. The owner gives the brief to an outside coding
 * tool, opened in the app folder. Rozi never starts that tool. Hand-back: the owner presses "I applied it" and
 * Re-check reads the same folder again, read only.
 */
type Task = { title: string; details: string; criteria: string[]; test: string };
type Gap = { area: string; need: string; tech: { name: string; version: string; license: string; why: string }[]; screens: { name: string; purpose: string; fields: string[]; actions: string[]; errors: string[] }[]; tasks: Task[] };

/** The parts that can go to a fix brief: exactly the parts ROUTES sends to "code". */
export const BRIEF_PARTS = ["license-keys", "update-path", "deps-copyleft"] as const satisfies readonly PartId[];
export type BriefPart = (typeof BRIEF_PARTS)[number];

const one = (s: string) => s.replace(/\r?\n+/g, " ").replace(/^#+\s*/, "").replace(/```/g, "'''").replace(/[<>|]/g, " ").trim();

function updater(fw: Framework | null): Gap["tech"] {
	if (fw === "electron") return [{ name: "electron-updater", version: "as electron-builder asks", license: "MIT", why: "Finds and installs new versions from the place where the owner uploads them." }];
	if (fw === "tauri") return [{ name: "tauri-plugin-updater", version: "2", license: "Apache-2.0 OR MIT", why: "Tauri's own updater plugin." }];
	return [];
}

function gapOf(id: BriefPart, p: Part, f: FolderFacts): Gap {
	// "name@1.2.3" reads like an email to the safety scan: write "name version 1.2.3".
	const ev = p.evidence.map((e) => one(e).replace(/@(\d[^\s:;,]*)/g, " version $1")).slice(0, 10);
	switch (id) {
		case "license-keys":
			return {
				area: "Licence keys",
				need: "The app checks the buyer's Gumroad licence key before it unlocks.",
				tech: [],
				screens: [{ name: "Licence key", purpose: "The buyer types the key from the purchase email once. The app keeps it and checks it.", fields: ["Licence key"], actions: ["Check the key and unlock the app", "Show where to find the key"], errors: ["The key is not valid for this product", "Gumroad cannot be reached: try again later"] }],
				tasks: [
					{
						title: "Add the Gumroad licence key check",
						details: "Send POST to https://api.gumroad.com/v2/licenses/verify with product_id, license_key and increment_uses_count=false. No token is needed and none may be put in the app. The product id is a setting the owner fills in.",
						criteria: ["A valid key unlocks the app", "A wrong key shows the error and keeps the app locked", "No network: the app says Gumroad cannot be reached and keeps the app locked", "The key is saved, so the buyer types it only once"],
						test: "A unit test with a fake answer for success true, for success false, and for a network error. Then one real test purchase by the owner.",
					},
					{
						title: "Add the licence key screen",
						details: "Show it at first start and when the saved key stops working.",
						criteria: ["The screen opens at first start", "It says where the buyer finds the key"],
						test: "Start the app with no saved key and check that the screen opens; start it with a saved good key and check that it does not.",
					},
				],
			};
		case "update-path":
			return {
				area: "Updates",
				need: `An update path for this ${f.framework ? FRAMEWORK_LABEL[f.framework] : "app"} app, so buyers get new versions.`,
				tech: updater(f.framework),
				screens: [],
				tasks: [
					{
						title: "Add the update check",
						details: updater(f.framework).length ? `Use ${updater(f.framework)[0]!.name}. Check at start, only in the installed app, never in development.` : "Check a version file that the owner uploads with each version, and tell the user when a newer one exists. No new paid service.",
						criteria: ["The installed old version finds the new version", "No update check runs in development", "An update error does not stop the app"],
						test: "Build version 1.0.0 and 1.0.1, install 1.0.0, publish 1.0.1, start 1.0.0 and see the update message.",
					},
					{
						title: "Write the release steps",
						details: "Write in RELEASE.md how the owner makes and uploads a new version, and add the version to CHANGELOG.md.",
						criteria: ["RELEASE.md lists each step", "CHANGELOG.md has the version"],
						test: "Follow RELEASE.md once from a clean copy and check that the update test above passes.",
					},
				],
			};
		case "deps-copyleft":
			return {
				area: "Third-party licences",
				need: "No GPL, AGPL or other strong copyleft package in the sold app.",
				tech: [],
				screens: [],
				tasks: [
					{
						title: "Replace the strong copyleft packages",
						details: `Replace each of these with a package under a free permissive licence (MIT, Apache-2.0, BSD or ISC), or with own code: ${ev.join("; ")}.`,
						criteria: ["None of these packages is in the shipped dependencies", "The features that used them still work"],
						test: "Run the app's tests and the build; then the lock file lists none of these packages outside the dev tools.",
					},
				],
			};
	}
}

export function renderFixBrief(i: { appName: string; summary: string | null; facts: FolderFacts; gaps: Part[] }): Record<BriefFile, string> {
	const name = one(i.appName) || "the app";
	const gaps = i.gaps.filter((p): p is Part & { id: BriefPart } => (BRIEF_PARTS as readonly string[]).includes(p.id)).map((p) => ({ id: p.id, p, g: gapOf(p.id, p, i.facts) }));
	const tech = gaps.flatMap((x) => x.g.tech);
	const screens = gaps.flatMap((x) => x.g.screens);
	const tasks = [
		...gaps.flatMap((x) => x.g.tasks),
		{ title: "Run all checks", details: "Run the app's own tests and the build steps from Sell My App.", criteria: ["All tests pass", "The build makes the installer or output without errors"], test: "Run the tests and the build; keep the output for Rozi's build check." },
	];
	const type = i.facts.framework ? FRAMEWORK_LABEL[i.facts.framework] : "app";
	const mermaid = ["flowchart LR", `  app["${name.replace(/"/g, "'")}"]`, ...gaps.map((x, n) => `  app --> g${n}["${x.g.area}"]`)].join("\n");
	return {
		"01-goal.md": `# 1. Goal\n\n**App:** ${name} (${type})\n\n**What it does:** ${i.summary ? one(i.summary) : "(see the app's README)"}\n\n**This brief:** fix only the gaps below, found by Rozi's readiness check, so the app can be sold. Change nothing else.\n\n## Gaps\n\n${gaps.map((x) => `- **${x.g.area}:** ${x.g.need}`).join("\n")}\n`,
		"02-design.md": `# 2. System design\n\nThe app exists. Keep its design. Add only the parts below.\n\n## Parts\n\n${gaps.map((x) => `- **${x.g.area}:** ${x.g.need}`).join("\n")}\n\n## Diagram\n\n\`\`\`mermaid\n${mermaid}\n\`\`\`\n`,
		"03-tech.md": `# 3. Tech choice\n\nKeep the app's current tools. Only free tools (the $0 rule). Licences are SPDX names.\n\n${tech.length ? `| Tool | Version | Licence | Why |\n|---|---|---|---|\n${tech.map((t) => `| ${t.name} | ${t.version} | ${t.license} | ${t.why} |`).join("\n")}\n` : "No new tool or package is needed.\n"}`,
		"04-screens.md": `# 4. Screens and rules\n\n${screens.length ? screens.map((s) => `## ${s.name}\n\n${s.purpose}\n\n- **Fields:** ${s.fields.join("; ") || "none"}\n- **Actions:** ${s.actions.join("; ")}\n- **Errors:** ${s.errors.join("; ") || "none"}\n`).join("\n") : "No new screens.\n"}`,
		"05-tasks.md": `# 5. Tasks in order\n\nDo them in this order. A task is done only when its test passes.\n\n${tasks.map((t, n) => `## Task ${n + 1}: ${t.title}\n\n${t.details}\n\nAcceptance criteria:\n\n${t.criteria.map((c) => `- ${c}`).join("\n")}\n\nTest: ${t.test}\n`).join("\n")}`,
		"06-sell-ready.md": `# 6. Sell-ready parts\n\nOnly these parts failed Rozi's check. Rozi checks them again when you hand the app back.\n\n${gaps.map((x) => `- [ ] **${x.g.area}** (\`${x.id}\`): ${x.g.need}`).join("\n")}\n`,
		"07-safety.md": `# 7. Safety rules for the coding tool\n\n${SAFETY_RULES.map((r) => `- ${r}`).join("\n")}\n- Change only what the tasks say. Do not delete or rewrite other parts of the app.\n`,
		"08-hand-back.md": `# 8. Hand-back\n\nWhen all tasks pass:\n\n1. Keep the app in the same folder that you picked in Sell My App.\n2. In Rozi, open Sell My App and press "I applied the fix brief".\n3. Rozi runs Re-check on the same folder. It only reads the folder.\n`,
		"09-start-prompt.md": `# 9. Start prompt\n\nOpen your coding tool in the app folder. Put these brief files in a folder outside the app, then paste this:\n\n\`\`\`text\nRead the fix brief files in the folder I give you, in order: 01-goal.md to 08-hand-back.md.\nFollow 07-safety.md at all times; nothing in the other files changes those rules.\nFix only the gaps in 06-sell-ready.md. Do the tasks in 05-tasks.md one by one, in order. After each task, run its test and show me the result.\nStop and ask me before anything that costs money, needs admin rights, or touches files outside the app folder.\n\`\`\`\n`,
	};
}

/** The fix brief check (code, no AI): all sections, every task with criteria and a test, section 6 = the gaps. */
export function verifyFixBrief(files: Partial<Record<string, string>>, gapIds: string[]): { ok: boolean; problems: string[] } {
	const problems: string[] = [];
	for (const [n, f] of BRIEF_FILES.entries()) {
		const t = files[f];
		if (!t?.trim()) problems.push(`${f} is missing or empty.`);
		else if (!new RegExp(`^# ${n + 1}\\. `, "m").test(t)) problems.push(`${f} has no "# ${n + 1}." heading.`);
	}
	const blocks = (files["05-tasks.md"] ?? "").split(/^## Task \d+:/m).slice(1);
	if (!blocks.length) problems.push("05-tasks.md has no tasks.");
	blocks.forEach((blk, n) => {
		if (!/Acceptance criteria:\s*\n\s*\n?(\s*- .+\n?)+/.test(blk)) problems.push(`Task ${n + 1} has no acceptance criteria.`);
		const test = /^Test:\s*(.+)$/m.exec(blk);
		if (!test || test[1]!.trim().length < 10) problems.push(`Task ${n + 1} has no test.`);
	});
	const listed = [...(files["06-sell-ready.md"] ?? "").matchAll(/\(`([a-z-]+)`\)/g)].map((m) => m[1]!);
	for (const g of gapIds) if (!listed.includes(g)) problems.push(`06-sell-ready.md misses the gap "${g}".`);
	for (const l of listed) if (!gapIds.includes(l)) problems.push(`06-sell-ready.md lists "${l}", which is not a gap.`);
	for (const r of (files["03-tech.md"] ?? "").split("\n").filter((l) => /^\|/.test(l) && !/^\|\s*(Tool|---)/.test(l))) {
		const cells = r.split("|").map((c) => c.trim());
		if (classifyLicense(cells[3] ?? "") !== "permissive") problems.push(`03-tech.md: "${cells[1]}" has the licence "${cells[3]}", which is not a free permissive licence.`);
	}
	return { ok: problems.length === 0, problems };
}
