import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { getSettings, KEYS, saveSettings, type LoginPref } from "../src/main/settings/settings";
import { saveSetup } from "../src/main/setup/setup";
import { DEFAULT_BUDGET, DEFAULT_NOTIFICATIONS } from "../src/shared/ipc/settings";
import { tempDir } from "./helpers";

const open: Db[] = [];
async function fresh(file = join(tempDir(), "rozi.db")) {
	const d = openFile(file);
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	return { d, file, r: createRepos(() => d) };
}
afterEach(() => {
	for (const d of open.splice(0)) if (d.isOpen) d.close();
});
/** Stands in for prefs.json. */
const memLogin = (): LoginPref & { value?: boolean } => {
	const l: LoginPref & { value?: boolean } = { get: () => l.value, set: (on) => (l.value = on) };
	return l;
};

const ALL = {
	country: "AE",
	payout: { localBank: false, mobileWallet: true, payoneer: true },
	aiImages: true,
	notifications: { permission: true, humanAction: false, workDone: false, workFailed: true },
	budget: { dailyTokens: 250_000, runTokens: 40_000 },
	schedule: { timeZone: "Asia/Karachi", onMissed: "skip", askMinutes: 60 },
	startAtLogin: false,
	shellMode: "always",
} as const;

describe("settings defaults", () => {
	it("a new profile has safe defaults", async () => {
		const { r } = await fresh();
		const s = getSettings(r, memLogin());
		expect(s.notifications).toEqual(DEFAULT_NOTIFICATIONS);
		expect(s.budget).toEqual(DEFAULT_BUDGET);
		expect(s.schedule.onMissed).toBe("ask");
		expect(s.schedule.askMinutes).toBe(30);
		expect(s.schedule.timeZone.length).toBeGreaterThan(0);
		expect(s.startAtLogin).toBe(true);
		expect(s.payout.payoneer).toBe(false);
		expect(s.aiImages).toBe(false);
		expect(s.shellMode, "shell commands ask every time by default").toBe("ask");
	});

	it("broken stored values fall back to the defaults", async () => {
		const { r } = await fresh();
		r.settings.set(KEYS.notifications, { permission: "yes" });
		r.settings.set(KEYS.budget, { dailyTokens: 1_000, runTokens: 50_000 });
		r.settings.set(KEYS.schedule, { timeZone: "Mars/Base", onMissed: "ask", askMinutes: 30 });
		const s = getSettings(r, memLogin());
		expect(s.notifications).toEqual(DEFAULT_NOTIFICATIONS);
		expect(s.budget).toEqual(DEFAULT_BUDGET);
		expect(s.schedule.timeZone).not.toBe("Mars/Base");
	});
});

describe("each setting saves and survives a restart", () => {
	it("every section, saved one by one, is still there after the database is opened again", async () => {
		const { d, file, r } = await fresh();
		saveSetup(r, { country: "PK", payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
		const login = memLogin();
		for (const [key, value] of Object.entries(ALL)) {
			const { settings, changed } = saveSettings(r, login, { [key]: value });
			expect(changed).toEqual([key]);
			expect(settings[key as keyof typeof settings]).toEqual(value);
		}
		d.close();
		const again = await fresh(file);
		expect(getSettings(again.r, login)).toEqual(ALL);
	});

	it("a save changes only the sections it names", async () => {
		const { r } = await fresh();
		const login = memLogin();
		saveSettings(r, login, ALL);
		const s = saveSettings(r, login, { aiImages: false }).settings;
		expect(s).toEqual({ ...ALL, aiImages: false });
	});
});

describe("bad input is refused and nothing is written", () => {
	it.each([
		["country cleared", { country: null }],
		["unknown country", { country: "XX" }],
		["run limit above daily limit", { budget: { dailyTokens: 10_000, runTokens: 20_000 } }],
		["limit too small", { budget: { dailyTokens: 10, runTokens: 10 } }],
		["limit not whole", { budget: { dailyTokens: 10_000.5, runTokens: 1_000 } }],
		["unknown time zone", { schedule: { timeZone: "Mars/Base", onMissed: "ask", askMinutes: 30 } }],
		["wait too long", { schedule: { timeZone: "UTC", onMissed: "ask", askMinutes: 9999 } }],
		["missed run runs silently", { schedule: { timeZone: "UTC", onMissed: "run", askMinutes: 30 } }],
		["half a notification set", { notifications: { permission: false } }],
		["unknown key", { telemetry: true }],
	])("%s", async (_name, bad) => {
		const { r } = await fresh();
		const login = memLogin();
		const before = getSettings(r, login);
		expect(() => saveSettings(r, login, bad)).toThrow();
		expect(getSettings(r, login)).toEqual(before);
	});
});
