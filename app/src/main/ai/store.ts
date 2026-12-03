import { KEY_LOST, MODEL_SLOTS, PROVIDER_META, ProviderKind, type ModelSlot, type ProviderView, type Slots, type SlotValue, type UsageGroup, type UsageRow, type UsageSummary } from "@shared/ipc/ai";
import { HAS_SUBSCRIPTION } from "@shared/edition";
import type { AiUsage, Provider } from "@shared/models";
import { inTransaction, type Db } from "../db/connection";
import type { NewRow } from "../db/repo";
import type { Repos } from "../db/repos";
import type { Keystore } from "../security/keystore";
import { createLimits, type Limits } from "./limits";
import { createMoneyCap, isPaidKind, type MoneyCap } from "./money-cap";
import { suggestModels } from "./providers/defaults";
import { route, SUBSCRIPTION_TRAINING_OFF_KEY, type DataClass, type RouteReason } from "./routing";
import type { ProviderConfig, TestConnectionResult } from "./providers/types";

const slotKey = (slot: ModelSlot) => `ai.slot.${slot}`;

export type SaveInput = {
	id?: string;
	kind: ProviderKind;
	name: string;
	/** Omit to keep the saved key. An empty string removes it. */
	apiKey?: string;
	baseUrl: string | null;
	defaultModel: string | null;
};

export type Resolved = { provider: Provider; kind: ProviderKind; modelId: string };

type ModelCache = { ids: string[]; fetchedAt: string };

const localDayParts = (now: Date): [number, number, number] => [now.getFullYear(), now.getMonth(), now.getDate()];

/**
 * Providers, model slots and the usage log. Everything the AI layer stores goes
 * through here. Keys are sealed before they touch the database and opened only
 * to build an adapter in main.
 */
export function createAiStore(deps: { repos: Repos; keystore: Keystore; getDb: () => Db; limits?: Limits; now?: () => Date }) {
	const { repos, keystore } = deps;
	const tx = <T>(fn: () => T): T => inTransaction(fn, deps.getDb());
	const limits = deps.limits ?? createLimits({ repos });

	/** Known API cost of one provider's calls in the owner's local day (the PC's time zone). */
	const spentToday = (providerId: string): number => {
		const [y, m, d] = localDayParts(deps.now?.() ?? new Date());
		const r = deps
			.getDb()
			.prepare(`SELECT coalesce(sum(cost_usd), 0) AS usd FROM ai_usage WHERE provider_id = ? AND billing = 'api' AND created_at >= ? AND created_at < ?`)
			.get(providerId, new Date(y, m, d).toISOString(), new Date(y, m, d + 1).toISOString()) as { usd: number };
		return r.usd;
	};
	const moneyCap: MoneyCap = createMoneyCap({ settings: repos.settings, spentToday });

	const kindOf = (p: Provider): ProviderKind | null => {
		const r = ProviderKind.safeParse(p.kind);
		return r.success ? r.data : null;
	};

	const toView = (p: Provider): ProviderView => ({
		id: p.id,
		kind: kindOf(p) ?? "custom",
		name: p.name,
		baseUrl: p.baseUrl,
		defaultModel: p.defaultModel,
		hasKey: !!p.secret && p.secret.length > 0,
		enabled: p.enabled,
		isDefault: p.isDefault,
		testOk: p.testOk,
		testError: p.testError,
		testedAt: p.testedAt,
		moneyCap: isPaidKind(kindOf(p)) ? (({ capUsd, spentUsd, reached }) => ({ capUsd, spentUsd, reached }))(moneyCap.status(p.id)) : null,
	});

	const all = (): Provider[] =>
		repos.providers
			.list({ orderBy: "name", desc: false })
			.filter((p) => kindOf(p))
			.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));

	const get = (id: string): Provider | null => repos.providers.get(id);

	const mustGet = (id: string): Provider => {
		const p = get(id);
		if (!p) throw new Error("Provider not found. It may have been deleted.");
		return p;
	};

	const NO_KEY_SAVED = "no API key is saved. Enter the key again in Settings (backups hold no keys).";
	const markKeyLost = (p: Provider) => {
		repos.providers.update(p.id, { testOk: false, testError: KEY_LOST, testedAt: (deps.now?.() ?? new Date()).toISOString() });
	};

	const getSlot = (slot: ModelSlot): SlotValue | null => repos.settings.get<SlotValue>(slotKey(slot)) ?? null;

	const store = {
		toView,
		/** Plan and rate limits per provider. */
		limits,
		/** Daily money cap per paid key. */
		moneyCap,
		list: (): ProviderView[] => all().map(toView),
		get,
		mustGet,

		/** Opens the key. Call only right before building an adapter. */
		async toConfig(p: Provider): Promise<ProviderConfig> {
			let apiKey: string;
			try {
				apiKey = await keystore.open(p.secret);
			} catch {
				markKeyLost(p);
				throw new Error(`${p.name}: ${KEY_LOST}`);
			}
			const kind = kindOf(p);
			// A provider restored from a backup has no key (backups hold no keys, TASK-164).
			if (!apiKey && kind && PROVIDER_META[kind].needsKey) throw new Error(`${p.name}: ${NO_KEY_SAVED}`);
			return { id: p.id, name: p.name, kind: kindOf(p) ?? "custom", apiKey, baseUrl: p.baseUrl, defaultModel: p.defaultModel };
		},

		/** At start: tries to open every saved key. A key that cannot be opened marks its provider (TASK-188). Returns their names. */
		async checkKeys(): Promise<string[]> {
			const lost: string[] = [];
			for (const p of all()) {
				if (!p.secret || p.secret.length === 0) {
					// Restored from a backup (backups hold no keys, TASK-164): routing must not pick it until the key is back.
					const kind = kindOf(p);
					if (kind && PROVIDER_META[kind].needsKey) {
						repos.providers.update(p.id, { testOk: false, testError: NO_KEY_SAVED, testedAt: (deps.now?.() ?? new Date()).toISOString() });
						lost.push(p.name);
					}
					continue;
				}
				try {
					await keystore.open(p.secret);
				} catch {
					markKeyLost(p);
					lost.push(p.name);
				}
			}
			return lost;
		},

		async save(input: SaveInput): Promise<Provider> {
			// Seal outside the transaction: encryption is async.
			const key = input.apiKey?.trim();
			const sealed = input.apiKey === undefined ? undefined : key ? await keystore.seal(key) : null;
			const baseUrl = input.baseUrl?.trim() || null;
			const defaultModel = input.defaultModel?.trim() || null;
			return tx(() => {
				if (input.id) {
					const before = mustGet(input.id);
					const changed = sealed !== undefined || before.baseUrl !== baseUrl || before.kind !== input.kind;
					return repos.providers.update(input.id, {
						kind: input.kind,
						name: input.name.trim(),
						baseUrl,
						defaultModel,
						...(sealed !== undefined ? { secret: sealed } : {}),
						// A new key or address makes the last test meaningless.
						...(changed ? { testOk: null, testError: null, testedAt: null, models: {} } : {}),
					})!;
				}
				const row: NewRow<Provider, "models" | "enabled" | "isDefault"> = {
					kind: input.kind,
					name: input.name.trim(),
					baseUrl,
					defaultModel,
					secret: sealed ?? null,
					isDefault: repos.providers.count() === 0,
				};
				return repos.providers.create(row);
			});
		},

		/** Deletes a provider, its key and any slot that pointed at it. */
		remove(id: string): void {
			tx(() => {
				const p = get(id);
				if (!p) return;
				repos.providers.remove(id);
				moneyCap.forget(id);
				for (const slot of MODEL_SLOTS) if (getSlot(slot)?.providerId === id) repos.settings.remove(slotKey(slot));
				if (p.isDefault) {
					const next = all().find((x) => x.enabled);
					if (next) repos.providers.update(next.id, { isDefault: true });
				}
			});
		},

		setEnabled(id: string, enabled: boolean): void {
			mustGet(id);
			repos.providers.update(id, { enabled });
		},

		setDefault(id: string): void {
			tx(() => {
				mustGet(id);
				for (const p of repos.providers.list({ where: { isDefault: true } })) repos.providers.update(p.id, { isDefault: false });
				repos.providers.update(id, { isDefault: true, enabled: true });
			});
		},

		/** A transient failure (rate limit, 5xx, no answer) does not undo an earlier pass: it says nothing about the key. */
		markTested(id: string, r: TestConnectionResult): void {
			if (!r.success && r.transient && get(id)?.testOk) return;
			repos.providers.update(id, { testOk: r.success, testError: r.success ? null : (r.error ?? "Failed").slice(0, 500), testedAt: new Date().toISOString() });
		},

		cachedModels(id: string, maxAgeMs: number): string[] | null {
			const m = get(id)?.models as Partial<ModelCache> | undefined;
			if (!m?.ids?.length || !m.fetchedAt) return null;
			return Date.now() - Date.parse(m.fetchedAt) < maxAgeMs ? m.ids : null;
		},

		storeModels(id: string, ids: string[]): void {
			if (get(id)) repos.providers.update(id, { models: { ids, fetchedAt: new Date().toISOString() } satisfies ModelCache });
		},

		getSlots(): Slots {
			return { main: getSlot("main"), vision: getSlot("vision"), cheap: getSlot("cheap") };
		},

		setSlot(slot: ModelSlot, value: SlotValue | null): void {
			if (!value) {
				repos.settings.remove(slotKey(slot));
				return;
			}
			mustGet(value.providerId);
			repos.settings.set(slotKey(slot), value);
		},

		/** Which provider and model a job on this slot runs on. The rules are in routing.ts. */
		resolveSlot(slot: ModelSlot, data: DataClass = "normal", opts: { paidFallback?: boolean } = {}): Resolved & { reason: RouteReason } {
			const s = getSlot(slot);
			const pinnedProvider = s ? get(s.providerId) : null;
			return route({
				slot,
				data,
				pinned: s && pinnedProvider ? { provider: pinnedProvider, modelId: s.modelId } : null,
				providers: all(),
				kindOf,
				subscriptionAvailable: HAS_SUBSCRIPTION,
				subscriptionTrainingOff: repos.settings.get(SUBSCRIPTION_TRAINING_OFF_KEY) === true,
				modelsOf: (p) => ((p.models as Partial<ModelCache> | undefined)?.ids ?? []).slice(),
				limitOf: (p) => limits.active(p.id),
				capOf: (p) => {
					if (!isPaidKind(kindOf(p))) return null;
					const c = moneyCap.status(p.id);
					return c.reached ? c : null;
				},
				paidFallback: opts.paidFallback === true,
			});
		},

		/** Fills empty slots (or slots on a deleted/disabled provider) from one provider's model list. */
		fillEmptySlots(providerId: string, models: string[]): Partial<Record<ModelSlot, string>> {
			const p = get(providerId);
			const kind = p && kindOf(p);
			if (!p || !kind) return {};
			const picks = suggestModels(kind, models, p.defaultModel);
			const done: Partial<Record<ModelSlot, string>> = {};
			for (const slot of MODEL_SLOTS) {
				const cur = getSlot(slot);
				const target = cur && get(cur.providerId);
				if (target && target.enabled) continue;
				if (!picks[slot]) continue;
				repos.settings.set(slotKey(slot), { providerId, modelId: picks[slot] } satisfies SlotValue);
				done[slot] = picks[slot];
			}
			return done;
		},

		recordUsage(row: NewRow<AiUsage, "attempt" | "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "durationMs">): AiUsage {
			return repos.aiUsage.create({ ...row, error: row.error ? row.error.slice(0, 1000) : null });
		},

		usageSummary(days: number): UsageSummary {
			const since = new Date(Date.now() - days * 86_400_000).toISOString();
			const r = deps
				.getDb()
				.prepare(
					`SELECT count(*) AS calls,
						coalesce(sum(ok = 0), 0) AS failed,
						coalesce(sum(input_tokens), 0) AS inputTokens,
						coalesce(sum(output_tokens), 0) AS outputTokens,
						coalesce(sum(CASE WHEN billing = 'api' THEN cost_usd END), 0) AS costUsd,
						coalesce(sum(billing = 'unknown'), 0) AS unpriced
					FROM ai_usage WHERE created_at >= ?`,
				)
				.get(since) as Omit<UsageSummary, "days">;
			return { days, calls: r.calls, failed: r.failed, inputTokens: r.inputTokens, outputTokens: r.outputTokens, costUsd: r.costUsd, unpriced: r.unpriced };
		},

		/** Tokens and known API cost between two ISO times (the Dashboard asks for one local day). */
		usageBetween(fromIso: string, toIso: string): { tokens: number; usd: number } {
			const r = deps
				.getDb()
				.prepare(
					`SELECT coalesce(sum(input_tokens + output_tokens), 0) AS tokens,
						coalesce(sum(CASE WHEN billing = 'api' THEN cost_usd END), 0) AS usd
					FROM ai_usage WHERE created_at >= ? AND created_at < ?`,
				)
				.get(fromIso, toIso) as { tokens: number; usd: number };
			return { tokens: r.tokens, usd: r.usd };
		},

		/**
		 * Usage grouped by the owner's local day or by purpose, for the last `days` local days.
		 * SQLite's 'localtime' uses the PC's time zone, the same as localDay() on the Dashboard.
		 */
		usageGrouped(by: "day" | "purpose", days: number): UsageGroup[] {
			const [y, m, d] = localDayParts(new Date());
			const since = new Date(y, m, d - (days - 1)).toISOString();
			const key = by === "day" ? "date(created_at, 'localtime')" : "purpose";
			const order = by === "day" ? "key DESC" : "tokens DESC, key";
			return deps
				.getDb()
				.prepare(
					`SELECT ${key} AS key,
						count(*) AS calls,
						coalesce(sum(ok = 0), 0) AS failed,
						coalesce(sum(input_tokens + output_tokens), 0) AS tokens,
						coalesce(sum(CASE WHEN billing = 'api' THEN cost_usd END), 0) AS costUsd,
						coalesce(sum(billing = 'unknown'), 0) AS unpriced
					FROM ai_usage WHERE created_at >= ? GROUP BY key ORDER BY ${order}`,
				)
				.all(since) as UsageGroup[];
		},

		/** Tokens in the usage log for one agent run. */
		usageForRun(runId: string): { calls: number; tokens: number } {
			return deps
				.getDb()
				.prepare(`SELECT count(*) AS calls, coalesce(sum(input_tokens + output_tokens), 0) AS tokens FROM ai_usage WHERE run_id = ?`)
				.get(runId) as { calls: number; tokens: number };
		},

		usageRecent(limit: number, failedOnly = false): UsageRow[] {
			return repos.aiUsage.list({ where: failedOnly ? { ok: false } : undefined, limit }).map((u) => ({
				id: u.id,
				providerName: u.providerName,
				providerKind: u.providerKind,
				model: u.model,
				slot: u.slot,
				purpose: u.purpose,
				attempt: u.attempt,
				ok: u.ok,
				error: u.error,
				inputTokens: u.inputTokens,
				outputTokens: u.outputTokens,
				cacheReadTokens: u.cacheReadTokens,
				cacheWriteTokens: u.cacheWriteTokens,
				costUsd: u.costUsd,
				billing: u.billing,
				durationMs: u.durationMs,
				runId: u.runId,
				createdAt: u.createdAt,
			}));
		},
	};
	return store;
}

export type AiStore = ReturnType<typeof createAiStore>;
