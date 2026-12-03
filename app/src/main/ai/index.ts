import { createImageService, ImageChoice, type ImageService } from "./image";
import { getSetup } from "../setup/setup";
import { join } from "node:path";
import { BudgetPrefs, DEFAULT_BUDGET } from "@shared/ipc/settings";
import { createBudget, type Budget } from "../agents/budget";
import { appFolders } from "../app/folders";
import { dayRange, localDay } from "../dashboard/dashboard";
import { db } from "../db/connection";
import { repos } from "../db/repos";
import { KEYS } from "../settings/settings";
import { keystore } from "../security/safe-storage";
import { createPriceBook, type PriceBook } from "./pricing";
import { createAiService, type AiService } from "./service";
import { createAiStore } from "./store";

/** The app's AI store and service. Built on first use, after boot has opened the database and folders. */
export const aiStore = createAiStore({ repos, keystore, getDb: db });

let prices: PriceBook | null = null;
let service: AiService | null = null;
let budget: Budget | null = null;

/** The token limits from Settings, read fresh each time, against today's usage log (owner's local day). */
export function tokenBudget(): Budget {
	budget ??= createBudget({
		limits: () => {
			const p = BudgetPrefs.safeParse(repos.settings.get(KEYS.budget));
			return p.success ? p.data : { ...DEFAULT_BUDGET };
		},
		usedToday: () => {
			const { from, to } = dayRange(localDay(new Date()));
			return aiStore.usageBetween(from, to).tokens;
		},
	});
	return budget;
}

export function priceBook(): PriceBook {
	prices ??= createPriceBook({ cacheFile: join(appFolders().cache, "model-prices.json") });
	return prices;
}

export function ai(): AiService {
	service ??= createAiService({ store: aiStore, prices: priceBook(), guard: () => tokenBudget().check() });
	return service;
}

let imageService: ImageService | null = null;
/** AI images (TASK-109): the owner's image provider and model, only while "Make images with AI" is on. */
export function images(): ImageService {
	imageService ??= createImageService({
		store: aiStore,
		kindOf: (id) => aiStore.get(id)?.kind ?? null,
		choice: () => imageChoice(),
		on: () => getSetup(repos).aiImages,
		guard: () => tokenBudget().check(),
	});
	return imageService;
}

export const IMAGE_CHOICE_KEY = "ai:image";
export function imageChoice(): ImageChoice | null {
	const r = ImageChoice.safeParse(repos.settings.get(IMAGE_CHOICE_KEY));
	return r.success ? r.data : null;
}
