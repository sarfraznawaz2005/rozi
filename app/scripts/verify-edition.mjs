// Public-build checks (TASK-056, TASK-166). Builds the public app unpacked (no installer) into dist-public/win-unpacked,
// then checks inside app.asar and app.asar.unpacked:
// 1. No Claude subscription: no Agent SDK or claude.exe, and no main code file (index, chunks, worker, host) imports it.
// 2. Skill and font licenses kept: every LICENSE, OFL, NOTICE and SOURCE.md file is in the package, byte for byte.
// 3. Rule list intact (PLAN section 2): key rule texts are in the public main code (and in the personal build).
// 4. No secrets: no key formats in our code or the package, no .env, key, certificate or database file, and no home
//    folder, user name or git email of this PC.
// Then builds the personal app again, so out/ is the normal dev build afterwards.
// Run: node scripts/verify-edition.mjs
import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, userInfo } from "node:os";
import { dirname, join, relative } from "node:path";

const require = createRequire(import.meta.url);
const asar = require(join(process.cwd(), "node_modules/.pnpm/@electron+asar@3.4.1/node_modules/@electron/asar"));
const run = (cmd, env = {}) => execSync(cmd, { stdio: "inherit", env: { ...process.env, ...env } });
const results = [];
const check = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
};

// Key formats (OpenAI, Anthropic, GitHub, AWS, private keys, Slack, Google).
const KEY_FORMATS = [/sk-ant-[A-Za-z0-9_-]{20,}/, /\bsk-(proj-)?[A-Za-z0-9]{32,}/, /\bgh[pousr]_[A-Za-z0-9]{36}/, /github_pat_[A-Za-z0-9_]{40,}/, /\bAKIA[0-9A-Z]{16}\b/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bxox[abprs]-[A-Za-z0-9-]{10,}/, /\bAIza[0-9A-Za-z_-]{35}\b/];
/** Paths in plain, forward-slash and JS-escaped (double backslash) form; names of 4 or more letters. Compared lower case. */
function mineList(paths, names) {
	const bs = String.fromCharCode(92);
	const out = [];
	for (const p of paths) if (p && p.length > 3) out.push(p, p.split(bs).join("/"), p.split(bs).join(bs + bs));
	for (const n of names) if (n && n.length >= 4) out.push(n);
	return [...new Set(out.map((x) => x.toLowerCase()))];
}
// Self-test: each key format and each path form must be found, so a pass below means something.
{
	const fakeKey = ["sk-ant-" + "a".repeat(24), "sk-" + "b".repeat(40), "ghp_" + "c".repeat(36), "github_pat_" + "d".repeat(44), "AKIA" + "E".repeat(16), "-----BEGIN RSA PRIVATE KEY-----", "xoxb-" + "1".repeat(12), "AIza" + "f".repeat(35)];
	const keysOk = KEY_FORMATS.every((re, i) => re.test(" " + fakeKey[i] + " "));
	const bs = String.fromCharCode(92);
	const sample = ["C:", "Users", "someone", "app"].join(bs);
	const m = mineList([sample], ["someone"]);
	const pathsOk = [sample, sample.split(bs).join("/"), JSON.stringify(sample)].every((t) => m.some((x) => t.toLowerCase().includes(x)));
	check("self-test: the secret and path scans find samples", keysOk && pathsOk);
}

try {
	run("node scripts/dist-public.mjs --dir");
	const res = "dist-public/win-unpacked/resources";
	const files = asar.listPackage(join(res, "app.asar"));
	const sdkInAsar = files.filter((f) => /claude-agent-sdk/i.test(f));
	check("app.asar has no Claude Agent SDK", sdkInAsar.length === 0, sdkInAsar.slice(0, 3).join(", "));
	const walk = (d) => (existsSync(d) ? readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)])) : []);
	const unpacked = walk(join(res, "app.asar.unpacked")).filter((f) => /claude-agent-sdk|claude\.exe/i.test(f));
	check("app.asar.unpacked has no Claude Agent SDK or claude.exe", unpacked.length === 0, unpacked.slice(0, 3).join(", "));
	// Archive paths use the Windows separator and start with one; compare with forward slashes.
	const norm = (f) => f.split(String.fromCharCode(92)).join("/");
	const read = (f) => asar.extractFile(join(res, "app.asar"), f.slice(1)).toString("utf8");
	// Since TASK-220 the bundler splits main code into chunks: read every main file, not only index.js.
	const mainFiles = files.filter((f) => /^\/out\/main\/.*\.(c?js)$/.test(norm(f)));
	const main = mainFiles.map(read).join("\n");
	check("main code has index, worker, host and chunks", ["/out/main/index.js", "/out/main/agent-worker.js", "/out/main/browser-host.js"].every((f) => mainFiles.some((m) => norm(m) === f)), `${mainFiles.length} files`);
	check("main code does not import the Agent SDK", !main.includes("claude-agent-sdk"));
	check("main code has the public stub", main.includes("not part of this build of Rozi"));

	// 2. Licenses: every license file under skills/ and fonts/ is in app.asar with the same bytes.
	const LICENSE_RE = /(^|[\\/])(LICEN[CS]E[^\\/]*|OFL[^\\/]*|NOTICE[^\\/]*|SOURCE\.md)$/i;
	const wanted = ["skills", "fonts"].flatMap((d) => walk(d)).filter((f) => LICENSE_RE.test(f));
	const missing = wanted.filter((f) => {
		const inPkg = "/" + f.split(String.fromCharCode(92)).join("/");
		const hit = files.find((x) => norm(x) === inPkg);
		return !hit || !asar.extractFile(join(res, "app.asar"), hit.slice(1)).equals(readFileSync(f));
	});
	check("skill and font license files are kept", wanted.length > 0 && missing.length === 0, `${wanted.length} files${missing.length ? `, missing or changed: ${missing.slice(0, 3).join(", ")}` : ""}`);
	const skillDirs = readdirSync("skills").filter((d) => statSync(join("skills", d)).isDirectory());
	const noSkill = skillDirs.filter((d) => !files.some((x) => norm(x) === `/skills/${d}/SKILL.md`));
	check("every skill is in the package", noSkill.length === 0, `${skillDirs.length} skills${noSkill.length ? `, missing: ${noSkill.join(", ")}` : ""}`);

	// 3. Rule list (PLAN section 2): texts that only exist where the rule is enforced.
	const RULES = [
		// Rule 10 too: agents get no email-send tool, and the send gate (TASK-156) runs the draft filter before Gmail.
		["7, 10 no money work and no email-send tool", "Rozi agents get no payment, payment QR, email-send or image tool."],
		["10 the draft filter guards every send", "a link that is not on the allowed list"],
		["2, 7 browser stops on a card or bank field", "The page has a card or bank field."],
		["1, 2 browser stops on a captcha", "The page has a captcha frame."],
		["8 code decides done (database trigger)", "Work is done only when every check passes."],
		["12 true facts only", "Rozi does not invent experience."],
		["4 no fake reviews", "Rozi does not write or buy reviews, ratings, likes or followers."],
		["11 quick earning gate", "agent hours (limit "],
	];
	const lost = RULES.filter(([, t]) => !main.includes(t)).map(([r]) => r);
	check("rule texts are in the public main code", lost.length === 0, `${RULES.length} rules${lost.length ? `, missing: ${lost.join("; ")}` : ""}`);

	// 4. Secrets. Key formats in our own code (out/, skills/, fonts/ text files) and any key, env, certificate or database
	// file anywhere in the package. Third-party packages are scanned for files only: their tests hold fake keys.
	// KEY_FORMATS and mineList: see the self-test at the top.
	let email = "";
	try {
		email = execSync("git config user.email", { encoding: "utf8" }).trim();
	} catch {}
	let gitName = "";
	try {
		gitName = execSync("git config user.name", { encoding: "utf8" }).trim();
	} catch {}
	const MINE = mineList([homedir(), process.cwd(), dirname(process.cwd())], [userInfo().username, gitName, email]);
	const ours = files.filter((f) => (/^\/(out|skills|fonts)\//.test(norm(f)) && /\.(c?js|html|css|json|md|txt)$/i.test(f)) || norm(f) === "/package.json");
	const keyHits = [];
	const mineHits = [];
	for (const f of ours) {
		const t = read(f);
		if (KEY_FORMATS.some((re) => re.test(t))) keyHits.push(norm(f));
		if (MINE.some((m) => t.toLowerCase().includes(m.toLowerCase()))) mineHits.push(norm(f));
	}
	check("no key or token format in Rozi's own packaged files", keyHits.length === 0, `${ours.length} files${keyHits.length ? `: ${keyHits.slice(0, 3).join(", ")}` : ""}`);
	check("no home folder, user name or git email of this PC in the package", mineHits.length === 0, mineHits.slice(0, 3).join(", "));
	const BAD_FILE = /(^|\/)(\.env(\..*)?|.*\.(pem|key|p12|pfx|sqlite|sqlite3|db)|id_rsa|id_ed25519|credentials\.json|\.npmrc)$/i;
	const all = [...files.map(norm), ...walk(join(res, "app.asar.unpacked")).map((f) => "/" + relative(res, f).split(String.fromCharCode(92)).join("/"))];
	const badFiles = all.filter((f) => BAD_FILE.test(f));
	check("no env, key, certificate or database file in the package", badFiles.length === 0, `${all.length} files${badFiles.length ? `: ${badFiles.slice(0, 5).join(", ")}` : ""}`);
	// Source maps of third-party packages (node_modules) hold only their own public code; Rozi's own code has none.
	const devStuff = files.map(norm).filter((f) => /^\/(tests|scripts|spike|\.aitasks|dist|src)\//.test(f) || (/\.map$/.test(f) && !f.startsWith("/node_modules/")));
	check("no tests, scripts, Rozi source or Rozi source maps in the package", devStuff.length === 0, devStuff.slice(0, 3).join(", "));
	const renderer = files.filter((f) => norm(f).includes("/out/renderer/assets/") && f.endsWith(".js")).map(read).join("\n");
	// The edition is fixed at build time; the picker list itself is checked in tests/edition.test.ts.
	check("renderer has the edition built in", renderer.length > 0 && !renderer.includes("__ROZI_EDITION__"));
	const size = walk(res).reduce((n, f) => n + statSync(f).size, 0);
	console.log(`     public resources size: ${(size / 1e6).toFixed(1)} MB`);
} finally {
	run("npx electron-vite build");
}
const personal = readdirSync("out/main", { recursive: true }).filter((f) => /\.(c?js)$/.test(String(f))).map((f) => readFileSync(join("out/main", String(f)), "utf8")).join("\n");
check("dev build is personal again (Agent SDK present)", personal.includes("claude-agent-sdk"));
check("the same rule texts are in the personal build", ["Rozi agents get no payment, payment QR, email-send or image tool.", "Work is done only when every check passes.", "Rozi does not invent experience."].every((t) => personal.includes(t)));
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} ok`);
process.exit(failed ? 1 : 0);
