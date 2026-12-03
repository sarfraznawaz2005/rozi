import { app } from "electron";
import { setupChannels } from "@shared/ipc/setup";
import { inTransaction } from "../db/connection";
import { repos } from "../db/repos";
import { getSetup, saveSetup } from "../setup/setup";
import { writeLog } from "../app/logger";
import { notifyDashboardChanged } from "./dashboard";
import { handle } from "./register";

export function registerSetupIpc(): void {
	// Windows region setting (Settings > Time and language > Region), not the display language.
	const os = () => app.getLocaleCountryCode();
	handle(setupChannels.get, () => getSetup(repos, os()));
	handle(setupChannels.save, (input) => {
		const s = inTransaction(() => saveSetup(repos, input, new Date(), os()));
		writeLog("app", "info", `setup saved: country ${s.country}, payoneer ${s.payout.payoneer ? "on" : "off"}, AI images ${s.aiImages ? "on" : "off"}`);
		notifyDashboardChanged();
		return s;
	});
}
