import {
	AppSettings,
	BudgetPrefs,
	DEFAULT_BUDGET,
	DEFAULT_NOTIFICATIONS,
	DEFAULT_SCHEDULE_ASK_MINUTES,
	DEFAULT_SHELL_MODE,
	ShellMode,
	NotificationPrefs,
	ScheduleDefaults,
	SettingsPatch,
} from "@shared/ipc/settings";
import type { Repos } from "../db/repos";
import { getSetup, KEYS as SETUP_KEYS } from "../setup/setup";

/** Database keys for the Settings page. Setup keys are shared with the wizard. */
export const KEYS = {
	...SETUP_KEYS,
	notifications: "notifications.types",
	budget: "budget.tokens",
	schedule: "schedule.defaults",
	shellMode: "agents.shellMode",
} as const;

/** "Start with Windows" lives in prefs.json, because the tray code reads it before anything else. */
export interface LoginPref {
	get: () => boolean | undefined;
	set: (on: boolean) => void;
}

const systemTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const parseOr = <T>(schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false } }, value: unknown, fallback: T): T => {
	const p = schema.safeParse(value);
	return p.success ? p.data : fallback;
};

/** All settings. Missing or broken values fall back to safe defaults. */
export function getSettings(r: Repos, login: LoginPref): AppSettings {
	const s = getSetup(r);
	return {
		country: s.country,
		payout: s.payout,
		aiImages: s.aiImages,
		notifications: parseOr(NotificationPrefs, r.settings.get(KEYS.notifications), { ...DEFAULT_NOTIFICATIONS }),
		budget: parseOr(BudgetPrefs, r.settings.get(KEYS.budget), { ...DEFAULT_BUDGET }),
		schedule: parseOr(ScheduleDefaults, r.settings.get(KEYS.schedule), {
			timeZone: systemTimeZone(),
			onMissed: "ask",
			askMinutes: DEFAULT_SCHEDULE_ASK_MINUTES,
		}),
		startAtLogin: login.get() ?? true,
		shellMode: parseOr(ShellMode, r.settings.get(KEYS.shellMode), DEFAULT_SHELL_MODE),
	};
}

/** Saves only the sections in the patch. Throws on invalid input; nothing is written then. */
export function saveSettings(r: Repos, login: LoginPref, raw: unknown): { settings: AppSettings; changed: (keyof SettingsPatch)[] } {
	const p = SettingsPatch.parse(raw);
	if (p.country !== undefined) r.settings.set(KEYS.country, p.country);
	if (p.payout !== undefined) r.settings.set(KEYS.payout, p.payout);
	if (p.aiImages !== undefined) r.settings.set(KEYS.aiImages, p.aiImages);
	if (p.notifications !== undefined) r.settings.set(KEYS.notifications, p.notifications);
	if (p.budget !== undefined) r.settings.set(KEYS.budget, p.budget);
	if (p.schedule !== undefined) r.settings.set(KEYS.schedule, p.schedule);
	if (p.startAtLogin !== undefined) login.set(p.startAtLogin);
	if (p.shellMode !== undefined) r.settings.set(KEYS.shellMode, p.shellMode);
	return { settings: getSettings(r, login), changed: Object.keys(p) as (keyof SettingsPatch)[] };
}
