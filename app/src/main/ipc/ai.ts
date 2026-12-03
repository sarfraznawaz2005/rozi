import { IMAGE_KINDS } from "../ai/image";
import { IMAGE_CHOICE_KEY, imageChoice } from "../ai";
import { repos } from "../db/repos";
import { aiChannels as ch, type ProviderDraft, type TestResult } from "@shared/ipc/ai";
import { writeLog } from "../app/logger";
import { aiStore as store, tokenBudget } from "../ai";
import { createProviderAdapter } from "../ai/providers";
import { claudeCliFound, SUBSCRIPTION_AVAILABLE } from "@edition";
import type { ProviderAdapter, TestConnectionResult } from "../ai/providers/types";
import { registerSecret } from "../security/redact";
import { dayRange, localDay } from "../dashboard/dashboard";
import { registerDashboardSource } from "./dashboard";
import { handle } from "./register";
import { activity } from "../activity";
import { SUBSCRIPTION_TRAINING_OFF_KEY } from "../ai/routing";

/** Model lists are kept for 10 minutes (in the provider row) so Settings stays quick. */
const MODEL_CACHE_MS = 10 * 60 * 1000;

async function savedAdapter(id: string): Promise<ProviderAdapter> {
	return createProviderAdapter(await store.toConfig(store.mustGet(id)));
}

/** Adapter for unsaved form values. A saved provider with an empty key field keeps its saved key. */
async function draftAdapter(d: ProviderDraft): Promise<ProviderAdapter> {
	const saved = d.id ? store.mustGet(d.id) : null;
	const typed = d.apiKey?.trim() ?? "";
	// Masked in logs and errors from now on, even though it is never stored.
	registerSecret(typed);
	const apiKey = typed || (saved ? (await store.toConfig(saved)).apiKey : "");
	return createProviderAdapter({ id: d.id ?? "draft", name: saved?.name ?? "draft", kind: d.kind, apiKey, baseUrl: d.baseUrl?.trim() || null, defaultModel: null });
}

async function timedTest(adapter: ProviderAdapter, modelId: string | undefined): Promise<{ r: TestConnectionResult; out: TestResult }> {
	const started = Date.now();
	const r = await adapter.testConnection(modelId);
	const model = modelId || adapter.config.defaultModel || undefined;
	return { r, out: { ok: r.success, error: r.error, transient: r.transient, model, ms: Date.now() - started } };
}

async function modelsFor(id: string, refresh: boolean): Promise<string[]> {
	const hit = refresh ? null : store.cachedModels(id, MODEL_CACHE_MS);
	if (hit) return hit;
	const models = await (await savedAdapter(id)).listModels();
	if (models.length) store.storeModels(id, models);
	return models;
}

export function registerAiIpc(): void {
	// Dashboard "AI cost today" and the token bar read the usage log.
	registerDashboardSource("usage", (day) => {
		const { from, to } = dayRange(day);
		return store.usageBetween(from, to);
	});

	handle(ch.list, () => store.list());

	handle(ch.save, async (input) => {
		if (input.kind === "claude-subscription" && !SUBSCRIPTION_AVAILABLE) throw new Error("The Claude subscription is not part of this build of Rozi.");
		return store.toView(await store.save(input));
	});

	handle(ch.remove, ({ id }) => {
		store.remove(id);
		writeLog("ai", "info", `provider removed: ${id}`);
		return { ok: true as const };
	});

	handle(ch.setEnabled, ({ id, enabled }) => {
		store.setEnabled(id, enabled);
		return { ok: true as const };
	});

	handle(ch.setDefault, ({ id }) => {
		store.setDefault(id);
		return { ok: true as const };
	});

	handle(ch.setMoneyCap, ({ id, usd }) => {
		store.mustGet(id);
		store.moneyCap.setCap(id, usd);
		writeLog("ai", "info", `money cap for ${id} set to $${usd.toFixed(2)}`);
		return { ok: true as const };
	});

	handle(ch.test, async ({ id, modelId }) => {
		const { r, out } = await timedTest(await savedAdapter(id), modelId);
		store.markTested(id, r);
		// A working provider fills any empty model slot.
		if (r.success) {
			try {
				const filled = store.fillEmptySlots(id, await modelsFor(id, false));
				if (Object.keys(filled).length) writeLog("ai", "info", `model slots filled: ${JSON.stringify(filled)}`);
			} catch (err) {
				writeLog("ai", "warn", "could not fill model slots", err);
			}
		}
		return out;
	});

	handle(ch.models, ({ id, refresh }) => modelsFor(id, !!refresh));

	handle(ch.draftModels, async (d) => (await draftAdapter(d)).listModels());

	handle(ch.draftTest, async ({ modelId, ...d }) => (await timedTest(await draftAdapter(d), modelId)).out);

	handle(ch.getSlots, () => store.getSlots());
	handle(ch.imageGet, () => ({
		choice: imageChoice(),
		providers: store
			.list()
			.filter((p) => (IMAGE_KINDS as readonly string[]).includes(p.kind))
			.map((p) => ({ id: p.id, name: p.name, kind: p.kind })),
	}));
	handle(ch.imageSet, (v) => {
		if (v && !store.get(v.providerId)) throw new Error("That provider no longer exists.");
		if (v && !(IMAGE_KINDS as readonly string[]).includes(String(store.get(v.providerId)?.kind))) throw new Error("This provider cannot make images in Rozi. Use OpenAI or a custom OpenAI-compatible provider.");
		repos.settings.set(IMAGE_CHOICE_KEY, v);
		return { ok: true as const };
	});

	handle(ch.setSlot, ({ slot, value }) => {
		store.setSlot(slot, value);
		return { ok: true as const };
	});

	handle(ch.usageSummary, ({ days }) => store.usageSummary(days));

	handle(ch.usageRecent, ({ limit, failedOnly }) => store.usageRecent(limit, failedOnly));
	handle(ch.usageByDay, ({ days }) => store.usageGrouped("day", days));
	handle(ch.usageByPurpose, ({ days }) => store.usageGrouped("purpose", days));
	handle(ch.budgetToday, () => ({ day: localDay(new Date()), ...tokenBudget().status(), liveRuns: tokenBudget().holds() }));

	handle(ch.claudeStatus, () => ({ cliFound: claudeCliFound() }));
	handle(ch.trainingOffGet, () => ({ on: repos.settings.get(SUBSCRIPTION_TRAINING_OFF_KEY) === true }));
	handle(ch.trainingOffSet, ({ on }) => {
		repos.settings.set(SUBSCRIPTION_TRAINING_OFF_KEY, on);
		activity().add({
			actor: "owner",
			kind: "credential",
			outcome: "ok",
			summary: on
				? "Said model training is off on the Claude account: the subscription may now read private data (customer email, app code)."
				: "Turned off the Claude training-off setting: the subscription no longer reads private data.",
		});
		return { on };
	});
}
