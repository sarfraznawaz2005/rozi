import type { ModelSlot, ProviderKind } from "@shared/ipc/ai";
import type { Provider } from "@shared/models";
import { cheapDefault, suggestModels } from "./providers/defaults";
import { getDefaultModel } from "./providers/models";
import { capMessage, MoneyCapError, NO_EXTRA_COST } from "./money-cap";

/**
 * Model routing (PLAN sections 5, 7 and 10a). Which provider and model does one job?
 *
 * - The slot says how hard the job is: "cheap" is routine work (short summaries, tags),
 *   "main" is agent work and final judgment (the Verifier), "vision" reads pictures.
 * - Normal data: the Claude subscription first where it can (it costs no extra money).
 *   A slot set to Ollama or to the subscription is kept. A slot set to a paid key is used
 *   only when the subscription cannot run. Then the default provider.
 * - Private data (customer email, the owner's app code): only a paid Anthropic or OpenAI key,
 *   local Ollama, or the subscription after the owner turned off model training in Claude's
 *   privacy settings. Paid key first. Free tiers that may train on the data are never used.
 * - A provider at a plan or rate limit (ai/limits.ts) is skipped until the limit ends.
 *   When the subscription is at its limit, a paid key is used only with the owner's consent
 *   for that run (`paidFallback`); else route() throws LimitPause and the run queue waits.
 * - A paid key at its daily money cap (ai/money-cap.ts) is skipped. When nothing else can do the
 *   job, route() throws MoneyCapError: paid work stops and the owner is told.
 */

export type DataClass = "normal" | "private";

export type RouteReason =
	/** The owner's slot setting. */
	| "slot"
	/** The Claude subscription was put before a paid key. */
	| "subscription"
	/** No usable slot setting: the default provider. */
	| "default"
	/** Private data: the first provider that may see it. */
	| "private";

export type Route = { provider: Provider; kind: ProviderKind; modelId: string; reason: RouteReason };

/** Settings key: the owner turned off model training in Claude's privacy settings. Only `true` counts. */
export const SUBSCRIPTION_TRAINING_OFF_KEY = "ai.subscription.trainingOff";

/** Kinds that may see private data. The subscription is added only when training is off. */
export const PRIVATE_DATA_KINDS: readonly ProviderKind[] = ["anthropic", "openai", "ollama"];
const PRIVATE_PAID: readonly ProviderKind[] = ["anthropic", "openai"];

export interface RouteInput {
	slot: ModelSlot;
	data: DataClass;
	/** The slot setting, when its provider still exists. */
	pinned: { provider: Provider; modelId: string } | null;
	/** Every provider with a known kind, the default one first. */
	providers: Provider[];
	kindOf: (p: Provider) => ProviderKind | null;
	/** False in the public build: it has no subscription. */
	subscriptionAvailable: boolean;
	subscriptionTrainingOff: boolean;
	/** The provider's cached live model list (empty when not fetched). */
	modelsOf: (p: Provider) => string[];
	/** A plan or rate limit on the provider now (ai/limits.ts), or null. */
	limitOf?: (p: Provider) => { until: string } | null;
	/** The owner said yes to a paid key for this run while the subscription is at its limit. */
	paidFallback?: boolean;
	/** The paid key has reached its daily money cap (ai/money-cap.ts), or null. */
	capOf?: (p: Provider) => { capUsd: number; spentUsd: number } | null;
}

/** The model a provider uses for a slot when the slot setting does not name one. */
export function modelFor(kind: ProviderKind, p: Provider, slot: ModelSlot, models: string[]): string {
	if (models.length) return suggestModels(kind, models, p.defaultModel)[slot];
	return slot === "cheap" ? cheapDefault(kind) : p.defaultModel || getDefaultModel(kind);
}

/**
 * The provider that would do the job is at a plan or rate limit. The run queue waits until `until`.
 * `paidInstead`: a paid key could do it now, but only with the owner's consent for this run.
 */
export class LimitPause extends Error {
	constructor(
		message: string,
		readonly until: string,
		readonly providerName: string,
		readonly paidInstead: { providerName: string } | null,
	) {
		super(message);
		this.name = "LimitPause";
	}
}

const timeText = (iso: string) => new Date(iso).toLocaleString("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit" });

export function route(input: RouteInput): Route {
	const { slot, kindOf } = input;
	const isSub = (k: ProviderKind | null) => k === "claude-subscription";
	const all = input.providers.filter((p) => p.enabled && kindOf(p) && (input.subscriptionAvailable || !isSub(kindOf(p))));
	const limitOf = (p: Provider) => input.limitOf?.(p) ?? null;
	const capOf = (p: Provider) => input.capOf?.(p) ?? null;
	/** Providers at a limit are skipped until it ends. Paid keys at their money cap are skipped until tomorrow. */
	const enabled = all.filter((p) => !limitOf(p) && !capOf(p));
	/** Enabled, and its last test did not fail. Preferred over a provider with a failed test. */
	const healthy = (p: Provider) => p.testOk !== false;
	const pick = (p: Provider, reason: RouteReason, modelId?: string): Route => {
		const kind = kindOf(p)!;
		const id = modelId || modelFor(kind, p, slot, input.modelsOf(p));
		if (!id) throw new Error(`"${p.name}" has no model. Pick one on the AI Providers page.`);
		return { provider: p, kind, modelId: id, reason };
	};
	const pinnedId = input.pinned?.provider.id;
	const pinned = pinnedId ? enabled.find((p) => p.id === pinnedId) : undefined;
	const pin = pinned ? { provider: pinned, modelId: input.pinned!.modelId } : null;
	const pinKind = pin ? kindOf(pin.provider) : null;
	/** Nothing usable, but something is only waiting for its limit to end. */
	const pauseFor = (list: Provider[]): LimitPause | null => {
		const waiting = list.flatMap((p) => {
			const l = limitOf(p);
			return l ? [{ p, until: l.until }] : [];
		});
		if (!waiting.length) return null;
		const first = waiting.sort((a, b) => Date.parse(a.until) - Date.parse(b.until))[0]!;
		return new LimitPause(`${first.p.name} is at its limit. Work can go on at ${timeText(first.until)}.`, first.until, first.p.name, null);
	};
	/** Nothing usable, but a paid key could do it if it were not at its money cap. */
	const capFor = (list: Provider[]): MoneyCapError | null => {
		const p = list.find((x) => capOf(x) && !limitOf(x));
		if (!p) return null;
		const c = capOf(p)!;
		return new MoneyCapError(capMessage(p.name, c.capUsd, c.spentUsd), p.id, p.name, c.capUsd, c.spentUsd);
	};

	if (input.data === "private") {
		const ok = (p: Provider) => {
			const k = kindOf(p);
			return !!k && (PRIVATE_DATA_KINDS.includes(k) || (isSub(k) && input.subscriptionTrainingOff));
		};
		if (pin && ok(pin.provider)) return pick(pin.provider, "slot", pin.modelId);
		const allowed = enabled.filter(ok);
		const order = (kinds: (k: ProviderKind) => boolean) => {
			const list = allowed.filter((p) => kinds(kindOf(p)!));
			return list.find(healthy) ?? list[0];
		};
		const p = order((k) => PRIVATE_PAID.includes(k)) ?? order((k) => k === "ollama") ?? order(isSub);
		if (p) return pick(p, "private");
		const pause = pauseFor(all.filter(ok));
		if (pause) throw pause;
		const capped = capFor(all.filter(ok));
		if (capped) throw capped;
		throw new Error(
			"This work has private data (customer email or app code). It can use only a paid Anthropic or OpenAI key, local Ollama, or the Claude subscription with model training turned off. Add one on the AI Providers page.",
		);
	}

	const limitedSub = all.find((p) => isSub(kindOf(p)) && healthy(p) && limitOf(p));
	const choose = (): Route | null => {
		// A slot set to the subscription or to Ollama costs no extra money: keep it.
		if (pin && (isSub(pinKind) || pinKind === "ollama")) return pick(pin.provider, "slot", pin.modelId);
		const sub = enabled.find((p) => isSub(kindOf(p)) && healthy(p));
		if (sub) return pick(sub, "subscription");
		// The subscription is at its limit: local Ollama costs nothing, so it goes before a paid key.
		const local = limitedSub && enabled.find((p) => kindOf(p) === "ollama" && healthy(p));
		if (local) return pick(local, "default");
		if (pin) return pick(pin.provider, "slot", pin.modelId);
		const p = enabled.find((x) => x.isDefault) ?? enabled.find((x) => x.testOk) ?? enabled[0];
		return p ? pick(p, "default") : null;
	};
	const r = choose();
	// The subscription would have done this job, but it is at its limit: a paid key needs consent for this run.
	if (limitedSub && r && !NO_EXTRA_COST.includes(r.kind) && !input.paidFallback) {
		const until = limitOf(limitedSub)!.until;
		throw new LimitPause(
			`${limitedSub.name} is at its limit until ${timeText(until)}. ${r.provider.name} could do this run now, but it costs money. Rozi needs your OK first.`,
			until,
			limitedSub.name,
			{ providerName: r.provider.name },
		);
	}
	if (r) return r;
	const pause = pauseFor(all);
	if (pause) throw pause;
	const capped = capFor(all);
	if (capped) throw capped;
	throw new Error("No AI provider is set up. Add one on the AI Providers page.");
}
