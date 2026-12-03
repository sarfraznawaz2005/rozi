/**
 * Personal build: the owner's Claude subscription is available.
 * Imported only through the "@edition" alias (electron.vite.config.ts). The public build loads public.ts instead,
 * so the Claude Agent SDK is not in its code at all.
 */
import { ClaudeSubscriptionAdapter, resolveClaudeCliPath } from "../ai/providers/claude-subscription";
import type { ProviderAdapter, ProviderConfig } from "../ai/providers/types";
import type { AgentRunner } from "../agents/runner";
import { createSubscriptionRunner, type SubscriptionRunnerDeps } from "../agents/subscription-runner";

export const SUBSCRIPTION_AVAILABLE: boolean = true;

export function subscriptionAdapter(config: ProviderConfig): ProviderAdapter {
	return new ClaudeSubscriptionAdapter(config);
}

export function claudeCliFound(): boolean {
	return !!resolveClaudeCliPath();
}

export function subscriptionRunner(deps: SubscriptionRunnerDeps): AgentRunner {
	return createSubscriptionRunner(deps);
}
