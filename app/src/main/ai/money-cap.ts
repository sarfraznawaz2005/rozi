import type { ProviderKind } from "@shared/ipc/ai";
import type { Price } from "./pricing";

/**
 * Hard money cap (PLAN section 10a, TASK-070).
 *
 * Each paid key has a daily limit in US dollars. The default is $1; the owner can change it per key.
 * "Spent today" is the sum of the known API cost in the usage log for that key, for the owner's
 * local day. At the limit, paid work on that key stops:
 * - the router does not pick the key (routing.ts),
 * - one-off AI calls are refused (service.ts),
 * - an agent run stops before its next model call (host.ts), with stop reason "money_cap".
 * Before each call Rozi adds the most the call can cost (its prompt and its output limit),
 * so one big step cannot go far past the cap.
 *
 * Calls with an unknown price have no cost in the log, so they do not count. The AI Providers
 * page shows them as "price unknown".
 */

export const MONEY_CAP_KEY = "ai.moneyCap";
export const DEFAULT_MONEY_CAP_USD = 1;
export const MONEY_CAP_MIN_USD = 0.01;
export const MONEY_CAP_MAX_USD = 1_000;

/** Kinds that cost no extra money per call. Anything else is a paid key. */
export const NO_EXTRA_COST: readonly ProviderKind[] = ["claude-subscription", "ollama"];
export const isPaidKind = (kind: ProviderKind | null | undefined): boolean => !!kind && !NO_EXTRA_COST.includes(kind);

export const usdText = (n: number): string => `$${n.toFixed(2)}`;

export class MoneyCapError extends Error {
	constructor(
		message: string,
		readonly providerId: string,
		readonly providerName: string,
		readonly capUsd: number,
		readonly spentUsd: number,
	) {
		super(message);
		this.name = "MoneyCapError";
	}
}

export interface MoneyCapStatus {
	capUsd: number;
	spentUsd: number;
	leftUsd: number;
	reached: boolean;
}

/** About 4 characters per token. Used only for the most a call can cost. */
const tokensIn = (prompt: unknown): number => Math.ceil(JSON.stringify(prompt ?? "").length / 4);

/** The most one model call can cost: its whole prompt at the input price, its output limit at the output price. */
export function maxCallUsd(price: Price, prompt: unknown, maxOutputTokens: number): number {
	return (tokensIn(prompt) * price.input + Math.max(0, maxOutputTokens) * price.output) / 1_000_000;
}

export function capMessage(name: string, capUsd: number, spentUsd: number): string {
	return `${name} reached its daily money cap (${usdText(spentUsd)} of ${usdText(capUsd)} spent today). Paid work on this key stops until tomorrow. You can raise the cap on the AI Providers page.`;
}

export interface MoneyCapDeps {
	settings: { get<T>(key: string): T | null | undefined; set(key: string, value: unknown): void };
	/** Known API cost in USD of this provider's calls today (owner's local day). */
	spentToday: (providerId: string) => number;
}

export function createMoneyCap(deps: MoneyCapDeps) {
	const caps = (): Record<string, number> => {
		const v = deps.settings.get<Record<string, number>>(MONEY_CAP_KEY);
		return v && typeof v === "object" && !Array.isArray(v) ? v : {};
	};

	const capOf = (providerId: string): number => {
		const c = caps()[providerId];
		return typeof c === "number" && Number.isFinite(c) && c >= MONEY_CAP_MIN_USD && c <= MONEY_CAP_MAX_USD ? c : DEFAULT_MONEY_CAP_USD;
	};

	const status = (providerId: string): MoneyCapStatus => {
		const capUsd = capOf(providerId);
		const spentUsd = Math.max(0, deps.spentToday(providerId));
		return { capUsd, spentUsd, leftUsd: Math.max(0, capUsd - spentUsd), reached: spentUsd >= capUsd };
	};

	return {
		capOf,
		status,

		/** The owner's cap for one key. Rounded to cents. */
		setCap(providerId: string, usd: number): void {
			if (!Number.isFinite(usd) || usd < MONEY_CAP_MIN_USD || usd > MONEY_CAP_MAX_USD) {
				throw new Error(`The daily money cap must be between ${usdText(MONEY_CAP_MIN_USD)} and ${usdText(MONEY_CAP_MAX_USD)}.`);
			}
			deps.settings.set(MONEY_CAP_KEY, { ...caps(), [providerId]: Math.round(usd * 100) / 100 });
		},

		/** A deleted key: its cap goes too. */
		forget(providerId: string): void {
			const { [providerId]: _, ...rest } = caps();
			deps.settings.set(MONEY_CAP_KEY, rest);
		},

		/** For the router: this paid key has no money left today. Free and subscription kinds never reach a cap. */
		reached(providerId: string, kind: ProviderKind | null): boolean {
			return isPaidKind(kind) && status(providerId).reached;
		},

		/**
		 * Before one paid call. Throws MoneyCapError when the key is at its cap, or when this call
		 * could take it past the cap. `maxUsd` is 0 when the price is unknown.
		 */
		check(p: { id: string; name: string; kind: ProviderKind }, maxUsd = 0): void {
			if (!isPaidKind(p.kind)) return;
			const s = status(p.id);
			if (s.reached || s.spentUsd + maxUsd > s.capUsd) throw new MoneyCapError(capMessage(p.name, s.capUsd, s.spentUsd), p.id, p.name, s.capUsd, s.spentUsd);
		},
	};
}

export type MoneyCap = ReturnType<typeof createMoneyCap>;
