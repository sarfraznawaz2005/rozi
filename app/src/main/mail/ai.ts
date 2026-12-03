import type { AiService } from "../ai/service";
import type { CheckedRequest } from "../ai/structured";

/**
 * The only way mail code calls AI (TASK-158, PLAN section 7a "Privacy"). `customer: true` is fixed here: the call is
 * routed as private data (paid Anthropic or OpenAI key, local Ollama, or the Claude subscription with training off;
 * free Gemini, OpenRouter, custom servers and the subscription with training on are refused before any call), and
 * CNIC, phones, emails, cards and IBANs are removed from the text first. A static test keeps every other AI call out
 * of src/main/mail.
 */
export function mailGenerate<T>(service: AiService, req: CheckedRequest<T>, ctx: { purpose: `mail.${string}`; abortSignal?: AbortSignal; maxOutputTokens?: number }) {
	return service.generateChecked<T>(req, { slot: "main", data: "private", customer: true, purpose: ctx.purpose, ...(ctx.abortSignal ? { abortSignal: ctx.abortSignal } : {}), ...(ctx.maxOutputTokens ? { maxOutputTokens: ctx.maxOutputTokens } : {}) });
}
