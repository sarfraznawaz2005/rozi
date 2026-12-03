import { settingsChannels } from "@shared/ipc/settings";
import { inTransaction } from "../db/connection";
import { repos } from "../db/repos";
import { loginPref as login } from "../app/prefs";
import { writeLog } from "../app/logger";
import { applyLoginItem } from "../app/tray";
import { getSettings, saveSettings } from "../settings/settings";
import { agentHost } from "../agents";
import { notifyDashboardChanged } from "./dashboard";
import { handle } from "./register";

export function registerSettingsIpc(): void {
	handle(settingsChannels.get, () => getSettings(repos, login));
	handle(settingsChannels.save, (input) => {
		const { settings, changed } = inTransaction(() => saveSettings(repos, login, input));
		if (changed.includes("startAtLogin")) applyLoginItem();
		// Running agents read the new shell setting at once.
		if (changed.includes("shellMode")) agentHost().setShellMode(settings.shellMode);
		writeLog("app", "info", `settings saved: ${changed.join(", ")}`);
		notifyDashboardChanged();
		return settings;
	});
}
