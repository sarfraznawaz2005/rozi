import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { getToday, localDay } from "../src/main/dashboard/dashboard";
import { saveSettings } from "../src/main/settings/settings";
import { saveSetup } from "../src/main/setup/setup";
import { DashboardToday } from "../src/shared/ipc/dashboard";
import { tempDir } from "./helpers";

const open: Db[] = [];
async function fresh() {
	const d = openFile(join(tempDir(), "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	return createRepos(() => d);
}
afterEach(() => {
	for (const d of open.splice(0)) if (d.isOpen) d.close();
});
const login = () => {
	let v: boolean | undefined;
	return { get: () => v, set: (on: boolean) => void (v = on) };
};
const NOW = new Date(2026, 10, 5, 23, 30); // 5 Nov 2026, 11:30 pm local

describe("dashboard today", () => {
	it("with no sources built yet, every number is null (not a fake 0) and the output matches the schema", async () => {
		const r = await fresh();
		const t = getToday(r, login(), {}, NOW);
		expect(DashboardToday.parse(t)).toEqual(t);
		expect(t).toMatchObject({ date: "2026-11-05", approvals: null, needsYou: null, incomePkr: null, cost: { tokensUsed: null, usd: null, tokenLimit: 500_000 } });
		expect(t.country).toBeNull();
	});

	it("shows live values from the sources and the current settings", async () => {
		const r = await fresh();
		const l = login();
		saveSetup(r, { country: "PK", payout: { localBank: true, mobileWallet: false, payoneer: false }, aiImages: false });
		let approvals = 0;
		const days: string[] = [];
		const sources = {
			approvals: () => approvals,
			needsYou: () => 2,
			incomePkr: (day: string) => (days.push(day), 1500),
			usage: () => ({ tokens: 12_000, usd: 0.034 }),
		};
		expect(getToday(r, l, sources, NOW)).toMatchObject({ approvals: 0, needsYou: 2, incomePkr: 1500, cost: { tokensUsed: 12_000, usd: 0.034 }, country: "PK", payoutMethods: 1 });
		approvals = 3;
		saveSettings(r, l, { budget: { dailyTokens: 80_000, runTokens: 20_000 }, payout: { localBank: true, mobileWallet: true, payoneer: true } });
		const t = getToday(r, l, sources, NOW);
		expect(t.approvals).toBe(3);
		expect(t.cost.tokenLimit).toBe(80_000);
		expect(t.payoutMethods).toBe(3);
		expect(days[0]).toBe("2026-11-05");
	});

	it("uses the local day, not the UTC day", () => {
		expect(localDay(new Date(2026, 10, 5, 0, 10))).toBe("2026-11-05");
		expect(localDay(new Date(2026, 10, 5, 23, 59))).toBe("2026-11-05");
		expect(localDay(new Date(2026, 0, 1, 0, 0))).toBe("2026-01-01");
	});
});
