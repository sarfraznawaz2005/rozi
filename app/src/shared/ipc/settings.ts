import { z } from "zod";
import { defineChannel, NoInput } from "./channels";
import { Country, PayoutMethods } from "./setup";

/** Which desktop notification types are on (PLAN section 6). The in-app list always shows every item. */
export const NotificationPrefs = z.object({
	permission: z.boolean(),
	humanAction: z.boolean(),
	workDone: z.boolean(),
	workFailed: z.boolean(),
});
export type NotificationPrefs = z.infer<typeof NotificationPrefs>;

export const TOKEN_LIMIT_MAX = 10_000_000;
/** Token limits (PLAN section 5). The agent runner (Phase 2) reserves tokens against these before each run. */
export const BudgetPrefs = z
	.object({
		dailyTokens: z.number().int().min(1_000).max(TOKEN_LIMIT_MAX),
		runTokens: z.number().int().min(1_000).max(TOKEN_LIMIT_MAX),
	})
	.refine((b) => b.runTokens <= b.dailyTokens, { message: "The limit for one run cannot be more than the daily limit.", path: ["runTokens"] });
export type BudgetPrefs = z.infer<typeof BudgetPrefs>;

const isTimeZone = (tz: string) => {
	try {
		new Intl.DateTimeFormat("en", { timeZone: tz });
		return true;
	} catch {
		return false;
	}
};

/** Defaults for new schedules (PLAN section 6). Each schedule can change them. */
export const ScheduleDefaults = z.object({
	timeZone: z.string().min(1).refine(isTimeZone, { message: "Unknown time zone." }),
	/** A slot missed while the PC slept: ask again or skip. Never run silently. */
	onMissed: z.enum(["ask", "skip"]),
	/** How long a slot waits for the owner's answer. No answer means no run. */
	askMinutes: z.number().int().min(5).max(240),
});
export type ScheduleDefaults = z.infer<typeof ScheduleDefaults>;

/** Shell commands for agents (owner-approved addition, PLAN section 10a). */
export const SHELL_MODES = ["off", "ask", "always"] as const;
export const ShellMode = z.enum(SHELL_MODES);
export type ShellMode = z.infer<typeof ShellMode>;
export const DEFAULT_SHELL_MODE: ShellMode = "ask";

export const DEFAULT_NOTIFICATIONS: NotificationPrefs = { permission: true, humanAction: true, workDone: true, workFailed: true };
export const DEFAULT_BUDGET: BudgetPrefs = { dailyTokens: 500_000, runTokens: 100_000 };
export const DEFAULT_SCHEDULE_ASK_MINUTES = 30;

export const AppSettings = z.object({
	country: Country.nullable(),
	payout: PayoutMethods,
	aiImages: z.boolean(),
	notifications: NotificationPrefs,
	budget: BudgetPrefs,
	schedule: ScheduleDefaults,
	startAtLogin: z.boolean(),
	shellMode: ShellMode,
});
export type AppSettings = z.infer<typeof AppSettings>;

/** A save changes only the sections it names. Country can be changed, never cleared. */
export const SettingsPatch = z
	.object({
		country: Country,
		payout: PayoutMethods,
		aiImages: z.boolean(),
		notifications: NotificationPrefs,
		budget: BudgetPrefs,
		schedule: ScheduleDefaults,
		startAtLogin: z.boolean(),
		shellMode: ShellMode,
	})
	.partial()
	.strict();
export type SettingsPatch = z.infer<typeof SettingsPatch>;

export const settingsChannels = {
	get: defineChannel("settings:get", NoInput, AppSettings),
	save: defineChannel("settings:save", SettingsPatch, AppSettings),
};
