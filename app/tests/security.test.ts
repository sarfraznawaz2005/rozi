import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appChannels } from "@shared/ipc/app";
import { configureLogger, logFile, writeLog } from "../src/main/app/logger";
import { openFile } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { IpcInputError, parseInput } from "../src/main/ipc/validate";
import { createKeystore, type Sealer } from "../src/main/security/keystore";
import { classifyLink } from "../src/main/security/links";
import { createPathGuard, PathDeniedError } from "../src/main/security/path-guard";
import { redact } from "../src/main/security/redact";
import { tempDir } from "./helpers";

describe("IPC validation", () => {
	it("accepts valid payloads", () => {
		expect(parseInput(appChannels.setTheme, { pref: "dark" })).toEqual({ pref: "dark" });
		expect(parseInput(appChannels.info, undefined)).toBeUndefined();
	});

	it("rejects invalid payloads with a validation error", () => {
		expect(() => parseInput(appChannels.setTheme, { pref: "neon" })).toThrow(IpcInputError);
		expect(() => parseInput(appChannels.setTheme, "dark")).toThrow(/Invalid input/);
		expect(() => parseInput(appChannels.setTitleBarColors, { color: "red; background:url(x)", symbolColor: "#fff" })).toThrow(IpcInputError);
		expect(() => parseInput(appChannels.info, { sneaky: true })).toThrow(IpcInputError);
	});
});

describe("path guard", () => {
	const root = tempDir();
	const projects = join(root, "projects");
	const outside = join(root, "outside");
	mkdirSync(projects, { recursive: true });
	mkdirSync(outside, { recursive: true });
	writeFileSync(join(outside, "secret.txt"), "x");
	const guard = createPathGuard([projects]);

	it("allows files inside an app folder", () => {
		expect(guard.check(join(projects, "a", "plan.json"))).toBe(join(projects, "a", "plan.json"));
		expect(guard.check(projects)).toBe(projects);
	});

	it("rejects ../ traversal out of a root", () => {
		expect(() => guard.check(join(projects, "..", "outside", "secret.txt"))).toThrow(PathDeniedError);
		expect(() => guard.check(`${projects}\\..\\outside\\secret.txt`)).toThrow(PathDeniedError);
		expect(() => guard.check(`${projects}/a/../../outside`)).toThrow(PathDeniedError);
	});

	it("rejects paths outside the roots and look-alike prefixes", () => {
		expect(() => guard.check(join(outside, "secret.txt"))).toThrow(PathDeniedError);
		expect(() => guard.check(`${projects}-evil\\x.txt`)).toThrow(PathDeniedError);
		expect(() => guard.check("C:\\Windows\\System32\\drivers\\etc\\hosts")).toThrow(PathDeniedError);
	});

	it("rejects malformed and dangerous path forms", () => {
		for (const bad of ["", "relative\\file.txt", "..\\x", `${projects}\\a\0b`, "\\\\server\\share\\x", "\\\\?\\C:\\x", "\\\\.\\PhysicalDrive0", `${projects}\\file.txt:hidden`, `${projects}\\NUL`, `${projects}\\con.txt`, 42, null]) {
			expect(() => guard.check(bad), String(bad)).toThrow(PathDeniedError);
		}
	});

	it("is case-insensitive on Windows", () => {
		if (process.platform !== "win32") return;
		expect(() => guard.check(join(projects.toUpperCase(), "x.json"))).not.toThrow();
	});

	it("does not follow a junction out of a root", () => {
		const link = join(projects, "escape");
		symlinkSync(outside, link, "junction");
		expect(() => guard.check(join(link, "secret.txt"))).toThrow(PathDeniedError);
	});

	it("allows a file the user picked in a dialog only when asked to", () => {
		const picked = join(outside, "secret.txt");
		guard.allowPicked(picked);
		expect(() => guard.check(picked)).toThrow(PathDeniedError);
		expect(guard.check(picked, { allowPicked: true })).toBe(picked);
		expect(() => guard.check(join(outside, "other.txt"), { allowPicked: true })).toThrow(PathDeniedError);
	});
});

describe("secrets", () => {
	// Reversible fake in place of safeStorage, which needs Electron.
	const fake: Sealer = {
		available: async () => true,
		seal: async (p) => new Uint8Array(Buffer.from(p, "utf8").map((b) => b ^ 0x5a)),
		open: async (s) => Buffer.from(Buffer.from(s).map((b) => b ^ 0x5a)).toString("utf8"),
	};

	it("round-trip through the keystore and the database, and never reach the log", async () => {
		const logs = tempDir();
		configureLogger(logs);
		const d = openFile(join(tempDir(), "rozi.db"));
		await runMigrations(d, MIGRATIONS);
		d.exec("CREATE TABLE sealed (id INTEGER PRIMARY KEY, secret BLOB)");
		const ks = createKeystore(fake);

		const key = "my-private-provider-key-1234567890"; // no known prefix: masked only because it was registered
		d.prepare("INSERT INTO sealed (id, secret) VALUES (1, ?)").run(await ks.seal(key));
		const stored = new Uint8Array((d.prepare("SELECT secret FROM sealed WHERE id = 1").get() as { secret: Uint8Array }).secret);
		expect(Buffer.from(stored).toString("utf8")).not.toContain(key);
		expect(await ks.open(stored)).toBe(key);

		writeLog("test", "info", `calling provider with key ${key}`);
		writeLog("test", "error", "request failed", new Error(`401 for key=${key}`));
		const text = readFileSync(logFile("test")!, "utf8");
		expect(text).not.toContain(key);
		expect(text).toContain("[REDACTED]");
		d.close();
	});

	it("refuse to seal when secure storage is unavailable", async () => {
		const ks = createKeystore({ ...fake, available: async () => false });
		await expect(ks.seal("abcdefghijkl")).rejects.toThrow(/not available/);
	});

	it("mask common key formats even when not registered", () => {
		const samples = [
			"sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
			"sk-or-v1-0123456789abcdef0123456789abcdef",
			"AIzaSyA1234567890abcdefghijklmnopqrstu",
			"Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
			'{"api_key": "zzzzzzzzzzzz"}',
			"https://x.test/v1?key=abcdef123456&q=1",
		];
		for (const s of samples) {
			const out = redact(s);
			expect(out, s).toContain("[REDACTED]");
			expect(out).not.toMatch(/abcdefghijklmnop|0123456789abcdef0123|zzzzzzzzzzzz|abcdef123456|payload\.sig/);
		}
		expect(redact("plain text with no keys")).toBe("plain text with no keys");
	});
});

describe("external links", () => {
	it("open known https hosts, ask for others, block other schemes", () => {
		expect(classifyLink("https://console.anthropic.com/settings").verdict).toBe("open");
		expect(classifyLink("https://openrouter.ai/keys").verdict).toBe("open");
		expect(classifyLink("https://example.com").verdict).toBe("ask");
		expect(classifyLink("https://openrouter.ai.evil.com").verdict).toBe("ask");
		expect(classifyLink("http://openrouter.ai").verdict).toBe("block");
		expect(classifyLink("file:///C:/Windows/system32/calc.exe").verdict).toBe("block");
		expect(classifyLink("javascript:alert(1)").verdict).toBe("block");
		expect(classifyLink("https://user:pw@github.com").verdict).toBe("block");
		expect(classifyLink("not a url").verdict).toBe("block");
	});
});
