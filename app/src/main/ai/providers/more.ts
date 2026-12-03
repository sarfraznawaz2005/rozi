import { OpenAICompatibleAdapter } from "./openai-compatible";
import type { ProviderConfig } from "./types";

/** Cerebras: OpenAI-compatible API. Free tier listed in PLAN section 10 (may end). */
export class CerebrasAdapter extends OpenAICompatibleAdapter {
	constructor(config: ProviderConfig) {
		super(config, { name: "cerebras", baseURL: "https://api.cerebras.ai/v1" });
	}
}

/** Mistral: OpenAI-compatible chat API. */
export class MistralAdapter extends OpenAICompatibleAdapter {
	constructor(config: ProviderConfig) {
		super(config, { name: "mistral", baseURL: "https://api.mistral.ai/v1" });
	}
}
