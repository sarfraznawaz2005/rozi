import type { CheckedRequest } from "../src/main/ai/structured";

export type Seen = { purpose: string; system: string; prompt: string; customer: boolean; problems: string[][] };

/** A fake AI: replies come one by one from a queue per purpose, and each goes through the real check and repair. */
export function fakeAi(queues: Record<string, unknown[]>) {
	const seen: Seen[] = [];
	return {
		seen,
		ai: () => ({
			describeSlot: () => ({ providerName: "Fake", kind: "ollama", modelId: "fake-model" }),
			async generateChecked<T>(req: CheckedRequest<T>, ctx: { purpose: string; customer?: boolean }) {
				const s: Seen = { purpose: ctx.purpose, system: req.system, prompt: req.prompt, customer: !!ctx.customer, problems: [] };
				seen.push(s);
				const q = queues[ctx.purpose] ?? [];
				for (let i = 1; q.length; i++) {
					const c = await req.check({ text: JSON.stringify(q.shift()) } as never, i);
					if (c.ok) return { value: c.value, attempts: i, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: undefined };
					s.problems.push(c.problems);
				}
				throw new Error(`no good reply: ${s.problems.at(-1)?.[0]}`);
			},
		}),
	};
}
