import { Country, DEFAULT_AI_IMAGES, DEFAULT_PAYOUT, PayoutMethods, SetupInput, type SetupState } from "@shared/ipc/setup";
import type { Repos } from "../db/repos";

/** Settings keys. One place, so Settings (TASK-050) and the country gate read the same values. */
export const KEYS = {
	country: "owner.country",
	payout: "payout.methods",
	aiImages: "ai.imageGeneration",
	completedAt: "setup.completedAt",
} as const;

/** Current setup. Missing or broken values fall back to the safe defaults (Payoneer off, AI images off). */
export function getSetup(r: Repos, osCountryCode = ""): SetupState {
	const os = Country.safeParse(osCountryCode.toUpperCase());
	const country = Country.safeParse(r.settings.get(KEYS.country));
	const payout = PayoutMethods.safeParse(r.settings.get(KEYS.payout));
	const aiImages = r.settings.get<unknown>(KEYS.aiImages);
	const completedAt = r.settings.get<unknown>(KEYS.completedAt);
	return {
		country: country.success ? country.data : null,
		payout: payout.success ? payout.data : { ...DEFAULT_PAYOUT },
		aiImages: typeof aiImages === "boolean" ? aiImages : DEFAULT_AI_IMAGES,
		completedAt: typeof completedAt === "string" && country.success ? completedAt : null,
		osCountry: os.success ? os.data : null,
	};
}

/** Saves the wizard choices and marks setup complete. Throws if the input is invalid (e.g. no country). */
export function saveSetup(r: Repos, raw: unknown, now = new Date(), osCountryCode = ""): SetupState {
	const input = SetupInput.parse(raw);
	r.settings.set(KEYS.country, input.country);
	r.settings.set(KEYS.payout, input.payout);
	r.settings.set(KEYS.aiImages, input.aiImages);
	if (!r.settings.get(KEYS.completedAt)) r.settings.set(KEYS.completedAt, now.toISOString());
	return getSetup(r, osCountryCode);
}
