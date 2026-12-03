import { z } from "zod";
import { HAS_SUBSCRIPTION } from "../edition";
import { defineChannel, NoInput, Ok } from "./channels";

export const PROVIDER_KINDS = [
	"anthropic",
	"claude-subscription",
	"openrouter",
	"openai",
	"google",
	"groq",
	"deepseek",
	"xai",
	"ollama",
	"zai",
	"cerebras",
	"mistral",
	"custom",
] as const;
export const ProviderKind = z.enum(PROVIDER_KINDS);
export type ProviderKind = z.infer<typeof ProviderKind>;
/** Kinds this build can add. The public build has no Claude subscription. */
export const PICKABLE_KINDS: readonly ProviderKind[] = PROVIDER_KINDS.filter((k) => HAS_SUBSCRIPTION || k !== "claude-subscription");

export type ProviderMeta = {
	label: string;
	/** One line under the label in the picker. */
	blurb: string;
	needsKey: boolean;
	needsBaseUrl: boolean;
	/** Shown in the form. Warnings and limits the user should know before relying on it. */
	note?: string;
	/** Where to get a key. Opened through the link allowlist. */
	keyUrl?: string;
	/** Cost hint for the picker. */
	price: "free" | "paid" | "subscription" | "local";
};

/** Labels and which fields each provider kind needs in the form. */
export const PROVIDER_META: Record<ProviderKind, ProviderMeta> = {
	anthropic: { label: "Anthropic API", blurb: "Claude models with your API key", needsKey: true, needsBaseUrl: false, price: "paid", keyUrl: "https://console.anthropic.com/settings/keys" },
	"claude-subscription": {
		label: "Claude subscription",
		blurb: "Uses your Claude Code login",
		needsKey: false,
		needsBaseUrl: false,
		price: "subscription",
		note: "Runs your own installed, signed-in Claude Code through the official Agent SDK. Personal use only. Rozi never reads your Claude login. Install Claude Code and run `claude` once in a terminal to sign in.",
	},
	openrouter: {
		label: "OpenRouter",
		blurb: "Hundreds of models, one key",
		needsKey: true,
		needsBaseUrl: false,
		price: "paid",
		keyUrl: "https://openrouter.ai/keys",
		note: "A free key works with the model openrouter/free. It picks a free model per request, so answers vary and free models may log what you send.",
	},
	openai: { label: "OpenAI", blurb: "GPT models", needsKey: true, needsBaseUrl: false, price: "paid", keyUrl: "https://platform.openai.com/api-keys" },
	google: {
		label: "Google Gemini",
		blurb: "Gemini models, free tier available",
		needsKey: true,
		needsBaseUrl: false,
		price: "paid",
		keyUrl: "https://aistudio.google.com/apikey",
		note: "The free tier may use what you send to train models. Rozi never uses free Gemini for email work.",
	},
	groq: { label: "Groq", blurb: "Very fast open models", needsKey: true, needsBaseUrl: false, price: "paid", keyUrl: "https://console.groq.com/keys" },
	deepseek: { label: "DeepSeek", blurb: "Low-cost strong models", needsKey: true, needsBaseUrl: false, price: "paid", keyUrl: "https://platform.deepseek.com/api_keys" },
	xai: { label: "xAI Grok", blurb: "Grok models", needsKey: true, needsBaseUrl: false, price: "paid", keyUrl: "https://console.x.ai" },
	ollama: { label: "Ollama", blurb: "Models on this PC", needsKey: false, needsBaseUrl: true, price: "local", note: "Ollama must be running. Default address: http://localhost:11434/v1" },
	zai: { label: "Z.AI (GLM)", blurb: "GLM models", needsKey: true, needsBaseUrl: false, price: "paid", keyUrl: "https://z.ai/manage-apikey/apikey-list" },
	cerebras: {
		label: "Cerebras",
		blurb: "Fast open models, free tier available",
		needsKey: true,
		needsBaseUrl: false,
		price: "paid",
		keyUrl: "https://cloud.cerebras.ai",
		note: "The free tier is a trial and may end.",
	},
	mistral: { label: "Mistral", blurb: "Mistral models, free tier available", needsKey: true, needsBaseUrl: false, price: "paid", keyUrl: "https://console.mistral.ai/api-keys" },
	custom: { label: "Custom", blurb: "Any OpenAI-compatible server", needsKey: true, needsBaseUrl: true, price: "paid", note: "Use the API root, for example https://api.example.com/v1" },
};

export const MODEL_SLOTS = ["main", "vision", "cheap"] as const;
export const ModelSlot = z.enum(MODEL_SLOTS);
export type ModelSlot = z.infer<typeof ModelSlot>;

export const SLOT_META: Record<ModelSlot, { label: string; description: string }> = {
	main: { label: "Main work", description: "Agent work and final checks. Use your strongest model." },
	vision: { label: "Vision", description: "Reads screenshots and pictures. The model must accept images." },
	cheap: { label: "Routine work", description: "Short summaries, tags and small fixes. A small or free model is fine." },
};

const Id = z.uuid();
/** Model ids: "claude-sonnet-5-5", "llama3.2:latest", "anthropic/claude-x", "models/gemini-x@001". */
export const ModelId = z.string().trim().min(1).max(200).regex(/^[\w.:/@+-]+$/, "Model id has characters that are not allowed");
const BaseUrl = z
	.string()
	.trim()
	.max(500)
	.refine((u) => u === "" || /^https?:\/\/[^\s]+$/i.test(u), "Use an http:// or https:// address");
const ApiKey = z.string().max(500);

/** A provider as the renderer sees it. The key never leaves main; only whether one is saved. */
export const ProviderView = z.object({
	id: z.string(),
	kind: ProviderKind,
	name: z.string(),
	baseUrl: z.string().nullable(),
	defaultModel: z.string().nullable(),
	hasKey: z.boolean(),
	enabled: z.boolean(),
	isDefault: z.boolean(),
	/** null = never tested. */
	testOk: z.boolean().nullable(),
	testError: z.string().nullable(),
	testedAt: z.string().nullable(),
	/** Paid keys only (null for the subscription and Ollama): the daily money cap and the known API cost today, in USD. */
	moneyCap: z.object({ capUsd: z.number(), spentUsd: z.number(), reached: z.boolean() }).nullable(),
});
export type ProviderView = z.infer<typeof ProviderView>;

/**
 * TASK-188: Windows keeps the key that opens saved API keys in Chromium's "Local State" file, which is
 * written about 10 s late. A hard kill right after the first key is saved loses it, and the saved key
 * cannot be opened again. Rozi then marks the provider with this text and asks for the key again.
 */
export const KEY_LOST = "Rozi could not open the saved API key. This happens when Rozi is closed by force right after a key is saved. Enter the key again and save.";


export const TestResult = z.object({
	ok: z.boolean(),
	error: z.string().optional(),
	/** Rate limit, timeout or 5xx: says nothing about the key. */
	transient: z.boolean().optional(),
	model: z.string().optional(),
	ms: z.number().optional(),
});
export type TestResult = z.infer<typeof TestResult>;

/** Unsaved form values. With `id` and no `apiKey`, main uses the saved key. */
export const ProviderDraft = z.object({
	id: Id.optional(),
	kind: ProviderKind,
	apiKey: ApiKey.optional(),
	baseUrl: BaseUrl.nullable().optional(),
});
export type ProviderDraft = z.infer<typeof ProviderDraft>;

export const SlotValue = z.object({ providerId: z.string(), modelId: z.string() });
export type SlotValue = z.infer<typeof SlotValue>;
export const Slots = z.object({ main: SlotValue.nullable(), vision: SlotValue.nullable(), cheap: SlotValue.nullable() });
export type Slots = z.infer<typeof Slots>;

export const Billing = z.enum(["api", "free", "subscription", "unknown"]);
export type Billing = z.infer<typeof Billing>;

export const UsageRow = z.object({
	id: z.string(),
	providerName: z.string(),
	providerKind: z.string(),
	model: z.string(),
	slot: z.string().nullable(),
	purpose: z.string(),
	attempt: z.number(),
	ok: z.boolean(),
	error: z.string().nullable(),
	inputTokens: z.number(),
	outputTokens: z.number(),
	cacheReadTokens: z.number(),
	cacheWriteTokens: z.number(),
	costUsd: z.number().nullable(),
	billing: Billing,
	durationMs: z.number(),
	/** The agent run of this call; null for calls outside a run. */
	runId: z.string().nullable(),
	createdAt: z.string(),
});
export type UsageRow = z.infer<typeof UsageRow>;

export const UsageSummary = z.object({
	days: z.number(),
	calls: z.number(),
	failed: z.number(),
	inputTokens: z.number(),
	outputTokens: z.number(),
	/** Sum of known API costs. Calls with an unknown price are counted in `unpriced`. */
	costUsd: z.number(),
	unpriced: z.number(),
});
export type UsageSummary = z.infer<typeof UsageSummary>;

/** One group of usage rows for the Usage page: a local day, or a purpose such as "agent.market-finder". */
export const UsageGroup = z.object({
	key: z.string(),
	calls: z.number(),
	failed: z.number(),
	tokens: z.number(),
	/** Known API cost only. */
	costUsd: z.number(),
	unpriced: z.number(),
});
export type UsageGroup = z.infer<typeof UsageGroup>;

/** Today's token budget (PLAN section 5). `reserved` is held for live agent runs. */
export const BudgetToday = z.object({
	day: z.string(),
	dailyLimit: z.number(),
	runLimit: z.number(),
	used: z.number(),
	reserved: z.number(),
	left: z.number(),
	liveRuns: z.number(),
});
export type BudgetToday = z.infer<typeof BudgetToday>;

export const aiChannels = {
	list: defineChannel("ai:providers:list", NoInput, z.array(ProviderView)),
	save: defineChannel(
		"ai:providers:save",
		z.object({
			id: Id.optional(),
			kind: ProviderKind,
			name: z.string().trim().min(1).max(80),
			/** Omit to keep the saved key. An empty string removes it. */
			apiKey: ApiKey.optional(),
			baseUrl: BaseUrl.nullable(),
			defaultModel: ModelId.nullable(),
		}),
		ProviderView,
	),
	remove: defineChannel("ai:providers:remove", z.object({ id: Id }), Ok),
	setEnabled: defineChannel("ai:providers:setEnabled", z.object({ id: Id, enabled: z.boolean() }), Ok),
	setDefault: defineChannel("ai:providers:setDefault", z.object({ id: Id }), Ok),
	/** The daily money cap of one paid key, in USD (PLAN section 10a). */
	setMoneyCap: defineChannel("ai:providers:setMoneyCap", z.object({ id: Id, usd: z.number().min(0.01).max(1000) }), Ok),
	test: defineChannel("ai:providers:test", z.object({ id: Id, modelId: ModelId.optional() }), TestResult),
	models: defineChannel("ai:providers:models", z.object({ id: Id, refresh: z.boolean().optional() }), z.array(z.string())),
	/** Models for unsaved form values. A typed key is used once and not stored. */
	draftModels: defineChannel("ai:providers:draftModels", ProviderDraft, z.array(z.string())),
	/** Tries one model with unsaved form values. Saves nothing. */
	draftTest: defineChannel("ai:providers:draftTest", ProviderDraft.extend({ modelId: ModelId.optional() }), TestResult),
	getSlots: defineChannel("ai:slots:get", NoInput, Slots),
	setSlot: defineChannel("ai:slots:set", z.object({ slot: ModelSlot, value: z.object({ providerId: Id, modelId: ModelId }).nullable() }), Ok),
	usageSummary: defineChannel("ai:usage:summary", z.object({ days: z.number().int().min(1).max(3650) }), UsageSummary),
	usageRecent: defineChannel("ai:usage:recent", z.object({ limit: z.number().int().min(1).max(500), failedOnly: z.boolean().optional() }), z.array(UsageRow)),
	/** Per local day, newest first. */
	usageByDay: defineChannel("ai:usage:byDay", z.object({ days: z.number().int().min(1).max(366) }), z.array(UsageGroup)),
	/** Per purpose (agent or feature), most tokens first. */
	usageByPurpose: defineChannel("ai:usage:byPurpose", z.object({ days: z.number().int().min(1).max(366) }), z.array(UsageGroup)),
	budgetToday: defineChannel("ai:budget:today", NoInput, BudgetToday),
	/** Only whether the claude program is installed. Rozi does not check the login (it never reads credential files). */
	claudeStatus: defineChannel("ai:claude:status", NoInput, z.object({ cliFound: z.boolean() })),
	/**
	 * The owner's word that model training is off on their Claude account. Only then may the subscription see private
	 * data (customer email, app code). Rozi cannot check it; the owner sets it after changing it in Claude's settings.
	 */
	trainingOffGet: defineChannel("ai:subscription:trainingOff:get", NoInput, z.object({ on: z.boolean() })),
	trainingOffSet: defineChannel("ai:subscription:trainingOff:set", z.object({ on: z.boolean() }), z.object({ on: z.boolean() })),
	/** AI images (TASK-109): the picked image provider and model, and the providers that can make images. */
	imageGet: defineChannel("ai:image:get", NoInput, z.object({ choice: z.object({ providerId: z.string(), modelId: z.string() }).nullable(), providers: z.array(z.object({ id: z.string(), name: z.string(), kind: z.string() })) })),
	imageSet: defineChannel("ai:image:set", z.object({ providerId: Id, modelId: ModelId }).nullable(), Ok),
};
