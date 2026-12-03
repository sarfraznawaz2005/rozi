import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { getSetup, KEYS, saveSetup } from "../src/main/setup/setup";
import { COUNTRY_CODES, SetupInput } from "../src/shared/ipc/setup";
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

const PK = { country: "PK", payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false };

describe("setup defaults", () => {
	it("a new profile has no country, Payoneer off, AI images off, and setup not complete", async () => {
		const { r } = await fresh();
		expect(getSetup(r)).toEqual({ country: null, payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false, completedAt: null, osCountry: null });
		expect(getSetup(r, "pk").osCountry).toBe("PK");
		expect(getSetup(r, "pk").country, "the Windows region is only a suggestion").toBeNull();
		expect(getSetup(r, "zz").osCountry).toBeNull();
	});

	it("broken stored values fall back to the safe defaults", async () => {
		const { r } = await fresh();
		r.settings.set(KEYS.payout, { payoneer: "yes" });
		r.settings.set(KEYS.aiImages, "on");
		r.settings.set(KEYS.country, "XX");
		r.settings.set(KEYS.completedAt, "2026-01-01T00:00:00.000Z");
		const s = getSetup(r);
		expect(s.payout.payoneer).toBe(false);
		expect(s.aiImages).toBe(false);
		expect(s.country).toBeNull();
		expect(s.completedAt, "no valid country means setup is not complete").toBeNull();
	});
});

describe("country is required", () => {
	it("refuses a save with no country, an empty country, or an unknown code", async () => {
		const { r } = await fresh();
		const { country: _drop, ...noCountry } = PK;
		for (const bad of [noCountry, { ...PK, country: "" }, { ...PK, country: null }, { ...PK, country: "XX" }, { ...PK, country: "pk" }]) {
			expect(() => saveSetup(r, bad)).toThrow();
			expect(SetupInput.safeParse(bad).success).toBe(false);
		}
		expect(getSetup(r).completedAt).toBeNull();
		expect(r.settings.get(KEYS.country)).toBeUndefined();
	});

	it("the list has every ISO country once", () => {
		expect(COUNTRY_CODES).toHaveLength(249);
		expect(new Set(COUNTRY_CODES).size).toBe(249);
		expect(COUNTRY_CODES).toContain("PK");
	});
});

describe("choices are saved", () => {
	it("keeps the choices after the database is closed and opened again", async () => {
		const { d, file, r } = await fresh();
		const saved = saveSetup(r, { country: "PK", payout: { localBank: true, mobileWallet: false, payoneer: true }, aiImages: true }, new Date("2026-11-05T10:00:00Z"));
		expect(saved.completedAt).toBe("2026-11-05T10:00:00.000Z");
		d.close();
		const again = await fresh(file);
		expect(getSetup(again.r)).toEqual({
			country: "PK",
			payout: { localBank: true, mobileWallet: false, payoneer: true },
			aiImages: true,
			completedAt: "2026-11-05T10:00:00.000Z",
			osCountry: null,
		});
	});

	it("a second save changes the choices but keeps the first completion date", async () => {
		const { r } = await fresh();
		saveSetup(r, PK, new Date("2026-11-05T10:00:00Z"));
		const s = saveSetup(r, { ...PK, country: "AE" }, new Date("2026-12-01T10:00:00Z"));
		expect(s.country).toBe("AE");
		expect(s.completedAt).toBe("2026-11-05T10:00:00.000Z");
	});
});
