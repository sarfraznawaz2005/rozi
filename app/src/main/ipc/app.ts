import { app, clipboard } from "electron";
import { appChannels } from "@shared/ipc/app";
import { appFolders } from "../app/folders";
import { pcChecks, realPcCheckDeps } from "../app/pc-checks";
import { applyTheme, themeState } from "../app/theme";
import { getMainWindow, TITLEBAR_HEIGHT } from "../app/window";
import { handle } from "./register";

export function registerAppIpc(): void {
	handle(appChannels.info, () => ({
		name: app.getName(),
		version: app.getVersion(),
		platform: process.platform,
		isPackaged: app.isPackaged,
	}));
	handle(appChannels.getTheme, () => themeState());
	handle(appChannels.pcChecks, () => pcChecks(realPcCheckDeps(appFolders().data)));
	handle(appChannels.setTheme, ({ pref }) => applyTheme(pref));
	handle(appChannels.copyText, ({ text }) => {
		clipboard.writeText(text);
		return { ok: true as const };
	});
	handle(appChannels.setTitleBarColors, ({ color, symbolColor }) => {
		getMainWindow()?.setTitleBarOverlay({ color, symbolColor, height: TITLEBAR_HEIGHT });
		return { ok: true as const };
	});
}
