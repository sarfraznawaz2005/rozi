import { z } from "zod";
import { defineChannel, NoInput, Ok } from "./channels";

export const ThemePref = z.enum(["light", "dark", "system"]);
export type ThemePref = z.infer<typeof ThemePref>;

export const ThemeState = z.object({
	pref: ThemePref,
	/** What is actually shown after resolving "system". */
	resolved: z.enum(["light", "dark"]),
});
export type ThemeState = z.infer<typeof ThemeState>;

export const AppInfo = z.object({
	name: z.string(),
	version: z.string(),
	platform: z.string(),
	isPackaged: z.boolean(),
});

/** A first-run check (TASK-165). `link` is a download page to open in the browser, or null. */
export const PcCheck = z.object({
	id: z.enum(["browser", "disk", "data-folder"]),
	level: z.enum(["ok", "warn", "fail"]),
	title: z.string(),
	detail: z.string(),
	link: z.string().url().nullable(),
});
export type PcCheck = z.infer<typeof PcCheck>;

export const appChannels = {
	/** First-run checks: browser, free disk space, data folder (TASK-165). */
	pcChecks: defineChannel("app:pc-checks", NoInput, z.array(PcCheck)),
	info: defineChannel("app:info", NoInput, AppInfo),
	getTheme: defineChannel("app:theme:get", NoInput, ThemeState),
	setTheme: defineChannel("app:theme:set", z.object({ pref: ThemePref }), ThemeState),
	/** Lets the title bar overlay (native window buttons) match the app colours. */
	setTitleBarColors: defineChannel(
		"app:titlebar:colors",
		z.object({ color: z.string().regex(/^#[0-9a-fA-F]{6}$/), symbolColor: z.string().regex(/^#[0-9a-fA-F]{6}$/) }),
		Ok,
	),
	/**
	 * Puts text on the clipboard (Copy buttons, TASK-074). Write only: the app never reads the clipboard.
	 * Needed because the window refuses every web permission, clipboard included (index.ts).
	 */
	copyText: defineChannel("app:clipboard:write", z.object({ text: z.string().min(1).max(20_000) }), Ok),
};

/** Push events from main to renderer. */
export const appEvents = {
	themeChanged: "app:theme:changed",
} as const;
