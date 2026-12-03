import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { acceptGuess } from "../src/main/sell";
import { createFolderReader, nodeReaderFs, type ReaderFs, removeSecrets } from "../src/main/sell/reader";
import { detectAppType, type Framework } from "../src/shared/sell/apptype";
import { tempDir } from "./helpers";

// A fake key made at run time, so no key-like text is in the repo.
const FAKE_KEY = `${"sk"}-proj${"Zq9xLm2"}${"a1b2c3d4e5f6g7h8i9j0".split("").reverse().join("")}`;

const pkg = (deps: Record<string, string>, extra = {}) => JSON.stringify({ name: "x", version: "1.2.3", dependencies: deps, ...extra });
const FIXTURES: [Framework, Record<string, string>][] = [
	["electron", { "package.json": pkg({ electron: "^33" }), "src/main.ts": "" }],
	["tauri", { "package.json": pkg({ react: "^19", "@tauri-apps/api": "^2" }), "src-tauri/tauri.conf.json": "{}", "src-tauri/Cargo.toml": "" }],
	["neutralino", { "neutralino.config.json": "{}", "resources/index.html": "" }],
	["dotnet-wpf", { "Notes/Notes.csproj": "<Project><PropertyGroup><UseWPF>true</UseWPF></PropertyGroup></Project>", "Notes/App.xaml": "" }],
	["dotnet-winforms", { "Tool.csproj": "<Project><PropertyGroup><UseWindowsForms>true</UseWindowsForms></PropertyGroup></Project>", "Form1.cs": "" }],
	["qt", { "CMakeLists.txt": "find_package(Qt6 REQUIRED COMPONENTS Widgets)", "main.cpp": "" }],
	["flutter-desktop", { "pubspec.yaml": "name: a\nflutter:\n  uses-material-design: true", "windows/runner/main.cpp": "", "lib/main.dart": "" }],
	["pyinstaller", { "app.spec": "a = Analysis(['main.py'])", "main.py": "" }],
	["expo", { "package.json": pkg({ expo: "~52", "react-native": "0.76" }), "app.json": '{"expo": {}}', "android/app/build.gradle": "" }],
	["react-native", { "package.json": pkg({ "react-native": "0.76" }), "android/app/build.gradle": "", "android/settings.gradle": "", "ios/App.xcodeproj/project.pbxproj": "" }],
	["flutter-mobile", { "pubspec.yaml": "name: a\nflutter:\n", "android/app/build.gradle": "", "ios/Runner/Info.plist": "", "lib/main.dart": "" }],
	["android-gradle", { "settings.gradle.kts": "", "app/build.gradle.kts": "", "app/src/main/AndroidManifest.xml": "" }],
	["xcode", { "Notes.xcodeproj/project.pbxproj": "", "Notes/ContentView.swift": "" }],
	["web-framework", { "package.json": pkg({ next: "15", react: "19" }), "app/page.tsx": "" }],
	["laravel", { "composer.json": '{"require": {"laravel/framework": "^11"}}', artisan: "", "package.json": pkg({ vite: "5" }) }],
	["php-composer", { "composer.json": '{"require": {"slim/slim": "^4"}}', "index.php": "" }],
	["static-html", { "index.html": "<html></html>", "style.css": "" }],
];

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

function writeTree(root: string, files: Record<string, string>) {
	for (const [rel, text] of Object.entries(files)) {
		const p = join(root, ...rel.split("/"));
		mkdirSync(join(p, ".."), { recursive: true });
		writeFileSync(p, text);
	}
}

describe("app type detection (TASK-172)", () => {
	it.each(FIXTURES)("finds %s from a folder on disk", async (fw, files) => {
		const root = tempDir();
		writeTree(root, files);
		const r = createFolderReader(root);
		const l = await r.list();
		const texts: Record<string, string> = {};
		for (const f of l.files) texts[f] = (await r.readText(f)) ?? "";
		const d = detectAppType(l.files, texts);
		expect(d.framework, JSON.stringify(d)).toBe(fw);
		expect(d.question).toBeNull();
		expect(d.evidence.length).toBeGreaterThan(0);
	});
	it("an unknown folder or two app types ask the owner", () => {
		const none = detectAppType(["notes.txt", "photo.jpg"], {});
		expect(none).toMatchObject({ framework: null, kind: null });
		expect(none.question).toMatch(/Pick the type/);
		const both = detectAppType(["Tool.csproj", "pubspec.yaml", "android/x", "ios/y"], { "Tool.csproj": "<UseWPF>true</UseWPF>", "pubspec.yaml": "flutter:\n" });
		expect(both.framework).toBeNull();
		expect(both.question).toMatch(/more than one app type/);
	});
});

describe("safe read-only folder reader (TASK-173)", () => {
	const build = () => {
		const root = tempDir();
		writeTree(root, {
			"package.json": pkg({ electron: "^33" }, { config: { apiKey: FAKE_KEY } }),
			"README.md": `# Notes\nSet OPENAI_API_KEY=${FAKE_KEY} to try it.\nIt keeps notes.`,
			".env": `OPENAI_API_KEY=${FAKE_KEY}`,
			".env.production": "X=1",
			"certs/server.pem": "-----BEGIN PRIVATE KEY-----",
			"Signing.PFX": "binary",
			"secrets/db.json": "{}",
			"Credentials/aws.txt": "x",
			"node_modules/left-pad/index.js": "",
			".git/config": "",
			"dist/app.exe": "",
			"src/main.ts": "console.log(1)",
		});
		return root;
	};
	const snapshot = (root: string) => {
		const out: Record<string, string> = {};
		const walk = (d: string) => {
			for (const f of readdirSync(d)) {
				const p = join(d, f);
				const st = statSync(p);
				if (st.isDirectory()) walk(p);
				else out[p] = `${createHash("sha256").update(readFileSync(p)).digest("hex")}:${st.mtimeMs}:${st.size}`;
			}
		};
		walk(root);
		return out;
	};

	it("never opens secret files, skips tool folders, and changes nothing", async () => {
		const root = build();
		const before = snapshot(root);
		const opened: string[] = [];
		const fs: ReaderFs = { ...nodeReaderFs, readFile: (p) => (opened.push(p), nodeReaderFs.readFile(p)), lstat: (p) => (opened.push(`lstat ${p}`), nodeReaderFs.lstat(p)) };
		const r = createFolderReader(root, fs);
		const l = await r.list();
		for (const f of l.files) await r.readText(f);
		expect(l.files.sort()).toEqual(["README.md", "package.json", "src/main.ts"]);
		expect(l.secretNames.sort()).toEqual([".env", ".env.production", "Credentials/", "Signing.PFX", "certs/server.pem", "secrets/"]);
		expect(l.skippedDirs.sort()).toEqual([".git", "dist", "node_modules"]);
		expect(opened.some((p) => /\.env|\.pem|\.pfx|secrets|credentials|node_modules|\.git/i.test(p))).toBe(false);
		await expect(r.readText(".env")).rejects.toThrow(/folder list/);
		await expect(r.readText("../outside.txt")).rejects.toThrow(/folder list/);
		expect(snapshot(root)).toEqual(before);
	});
	it("removes secret values, keeping only file and line", () => {
		const a = removeSecrets("README.md", `# Notes\nSet OPENAI_API_KEY=${FAKE_KEY} to try it.`);
		expect(a.text).not.toContain(FAKE_KEY);
		expect(a.found).toHaveLength(1);
		expect(a.found[0]).toMatch(/^README\.md line 2: looks like /);
		const b = removeSecrets("package.json", JSON.stringify({ config: { apiKey: FAKE_KEY } }));
		expect(b.text).not.toContain(FAKE_KEY);
		expect(b.found.join(" ")).not.toContain(FAKE_KEY);
	});
	it("removes the common secret shapes of app folders (values made at run time)", () => {
		const v = (s: string) => `${s}${"Hq4Lw9Zr2Tx8Vb6N".split("").reverse().join("")}`;
		const pw = v("pw");
		const stripe = `sk_${"live"}_${v("st")}`;
		const urlPw = v("url");
		const pemBody = v("PEMBODY");
		const jwt = v("jwt");
		const text = [
			`DB_PASSWORD=${pw}`,
			`STRIPE_SECRET_KEY=${stripe}`,
			`pay(${JSON.stringify(stripe)})`,
			`DATABASE_URL=postgres://app:${urlPw}@db.local:5432/app`,
			`  "jwtSecret": "${jwt}",`,
			"-----BEGIN RSA PRIVATE KEY-----",
			pemBody,
			"-----END RSA PRIVATE KEY-----",
			JSON.stringify({ key: `-----BEGIN PRIVATE KEY-----\n${pemBody}\n-----END PRIVATE KEY-----` }),
			"password: form.value is fine to keep",
		].join("\n");
		const r = removeSecrets("config.txt", text);
		for (const secret of [pw, stripe, urlPw, pemBody, jwt]) expect(r.text, secret.slice(0, 4)).not.toContain(secret);
		expect(r.text.split("\n")).toHaveLength(10);
		expect(r.found.join(" ")).toMatch(/line 1: .*line 2: /);
		expect(r.found.join(" ")).toMatch(/line 6: looks like a private key/);
		for (const secret of [pw, stripe, urlPw, pemBody, jwt]) expect(r.found.join(" ")).not.toContain(secret);
	});
	it("does not follow a junction to a folder outside", async () => {
		const outside = tempDir();
		writeTree(outside, { "private-notes.txt": "outside" });
		const root = tempDir();
		writeTree(root, { "package.json": pkg({ electron: "33" }) });
		symlinkSync(outside, join(root, "linked"), "junction");
		const l = await createFolderReader(root).list();
		expect(l.files).toEqual(["package.json"]);
		expect(l.links).toEqual(["linked"]);
	});
	it("the reader and the Sell code have no way to write, delete or run anything", () => {
		const strip = (f: string) => readFileSync(join(import.meta.dirname, "..", f), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
		const reader = strip("src/main/sell/reader.ts");
		// The reader uses only these four file calls.
		const used = new Set([...reader.matchAll(/\bfsp\.(\w+)/g)].map((m) => m[1]));
		expect([...used].sort()).toEqual(["lstat", "readFile", "readdir", "realpath"]);
		expect(reader).toMatch(/import \* as fsp from "node:fs\/promises";/);
		expect(reader).not.toMatch(/from "node:fs"|from "fs"|node:child_process/);
		expect(reader).not.toMatch(/flag:\s*["'][^"']*[wa+]/);
		const index = strip("src/main/sell/index.ts");
		expect(index).not.toMatch(/from "node:fs|from "fs|node:child_process|shell\.|openPath|openExternal/);
		for (const src of [reader, index]) expect(src).not.toMatch(/(?<![.\w])(exec|execFile|spawn|fork|eval)\s*\(|\bnew Function\(/);
	});
});

describe("Ask box guess (TASK-171)", () => {
	it("accepts only a drive-letter path written in the request", () => {
		const req = String.raw`In D:\Apps\notes there is an app, let us sell it`;
		expect(acceptGuess(req, String.raw`D:\Apps\notes`)).toBe(String.raw`D:\Apps\notes`);
		expect(acceptGuess(req, String.raw`D:\Apps\notes\ `.trim())).toBe(String.raw`D:\Apps\notes`);
		expect(acceptGuess(req, String.raw`D:\Apps\other`)).toBeNull();
		expect(acceptGuess(String.raw`sell \\server\share\app`, String.raw`\\server\share\app`)).toBeNull();
		expect(acceptGuess(String.raw`in D:\Apps\..\Windows`, String.raw`D:\Apps\..\Windows`)).toBeNull();
		expect(acceptGuess(req, null)).toBeNull();
	});
});

describe("sell_apps table (migration 27)", () => {
	it("the confirmed folder never changes", async () => {
		const d = openFile(join(tempDir(), "rozi.db"));
		open.push(d);
		await runMigrations(d, MIGRATIONS);
		d.prepare("INSERT INTO sell_apps (id, request, folder, listing, detection, created_at, updated_at) VALUES ('a', 'sell it', 'D:\\Apps\\x', '{}', '{}', 't', 't')").run();
		expect(() => d.prepare("UPDATE sell_apps SET folder = 'C:\\Windows' WHERE id = 'a'").run()).toThrow(/does not change/);
		d.prepare("UPDATE sell_apps SET report = '{}' WHERE id = 'a'").run();
	});
});
