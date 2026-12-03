import { generateImage } from "ai";
import { z } from "zod";
import { describeProviderError } from "./providers/errors";
import { createProviderAdapter } from "./providers";
import type { ProviderAdapter, ProviderConfig } from "./providers/types";
import type { AiStore } from "./store";
import { scrubCustomerText } from "../privacy/pii";
import { PRIVATE_DATA_KINDS } from "./routing";
import { redact } from "../security/redact";

/**
 * AI images (TASK-109). Only when "Make images with AI" is on, with the image provider and model the owner picks in
 * Settings. Each image: the daily token limit is checked first, the paid key's money cap is checked first, and a
 * usage row is written (ok or failed). Image prices are not in the price book, so the cost shows "price unknown"
 * unless the provider is free. Providers often report no tokens for an image: then it counts as IMAGE_TOKENS.
 * Known limit: with no price, an image does not add to the paid key's money cap total; only a key already at its
 * cap is refused. The daily token limit is what limits images.
 */
export const IMAGE_KINDS = ["openai", "custom"] as const;
/** What one image counts in the daily limit when the provider reports no tokens (an estimate, not a price). */
export const IMAGE_TOKENS = 5_000;

export const ImageChoice = z.object({ providerId: z.string().min(1), modelId: z.string().trim().min(1).max(200) });
export type ImageChoice = z.infer<typeof ImageChoice>;

export class ImageError extends Error {}

export function createImageService(deps: {
	store: Pick<AiStore, "toConfig" | "recordUsage" | "moneyCap"> & { get(id: string): { id: string; name: string; enabled: boolean; kind?: string | null } | null };
	kindOf: (providerId: string) => string | null;
	choice: () => ImageChoice | null;
	on: () => boolean;
	guard?: () => void;
	buildAdapter?: (c: ProviderConfig) => ProviderAdapter;
}) {
	const build = deps.buildAdapter ?? createProviderAdapter;
	return {
		/** ctx.customer: the run works on a customer request; personal numbers leave the prompt first (privacy/pii.ts). */
		async make(input: { prompt: string; size: string }, ctx: { purpose: string; customer?: boolean }): Promise<{ base64: string; tokens: number }> {
			if (!deps.on()) throw new ImageError("AI image generation is off in Settings.");
			const c = deps.choice();
			if (!c) throw new ImageError("Pick the image provider and model in Settings, under AI images.");
			const p = deps.store.get(c.providerId);
			const kind = deps.kindOf(c.providerId);
			if (!p || !kind) throw new ImageError("The image provider was removed. Pick another one in Settings.");
			if (!p.enabled) throw new ImageError(`The image provider "${p.name}" is turned off.`);
			if (!(IMAGE_KINDS as readonly string[]).includes(kind)) throw new ImageError(`"${p.name}" cannot make images in Rozi. Use OpenAI or a custom OpenAI-compatible provider.`);
			// Customer work is private data: the same provider rule as text (ai/routing.ts).
			if (ctx.customer && !(PRIVATE_DATA_KINDS as readonly string[]).includes(kind))
				throw new ImageError(`This image is for customer work, and "${p.name}" may not see customer data. Use an OpenAI key for images.`);
			deps.guard?.();
			deps.store.moneyCap.check({ id: p.id, name: p.name, kind: kind as never });
			const adapter = build(await deps.store.toConfig(p as never));
			if (!adapter.createImageModel) throw new ImageError(`"${p.name}" cannot make images.`);
			const started = Date.now();
			const row = (ok: boolean, tokens: number, error: string | null) =>
				deps.store.recordUsage({
					providerId: p.id,
					providerKind: kind,
					providerName: p.name,
					model: c.modelId,
					slot: "image",
					purpose: ctx.purpose,
					attempt: 1,
					ok,
					error,
					inputTokens: 0,
					outputTokens: tokens,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					costUsd: kind === "ollama" ? 0 : null,
					billing: "unknown",
					durationMs: Date.now() - started,
				} as never);
			try {
				const prompt = ctx.customer ? (await scrubCustomerText(input.prompt)).text : input.prompt;
				const r = await generateImage({ model: adapter.createImageModel(c.modelId), prompt, size: input.size as `${number}x${number}`, n: 1, maxRetries: 1 });
				const reported = r.calls?.reduce((n, call) => n + ((call as { usage?: { totalTokens?: number } }).usage?.totalTokens ?? 0), 0) ?? 0;
				const tokens = reported > 0 ? reported : IMAGE_TOKENS;
				row(true, tokens, null);
				return { base64: r.image.base64, tokens };
			} catch (err) {
				row(false, 0, redact(describeProviderError(err).message));
				throw err;
			}
		},
	};
}

export type ImageService = ReturnType<typeof createImageService>;
