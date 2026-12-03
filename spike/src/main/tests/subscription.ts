// P09: SubscriptionRunner in a packaged app.
import { runInWorker } from './agent';
import type { TestResult } from './harness';

export async function subscriptionTest(): Promise<TestResult> {
  const reply = await runInWorker({}, 180_000, 'subscription-worker.js');
  const r = reply.result ?? {};
  const tools = (r['initTools'] as string[] | undefined) ?? [];
  const onlyRozi = tools.length > 0 && tools.every((t) => t.startsWith('mcp__app__'));
  const ok =
    reply.ok &&
    onlyRozi &&
    r['exeInUnpacked'] === true &&
    r['toolRuns'] === 1 &&
    String(r['resultText']).trim() === '5' &&
    reply.queue.length > 0;
  return { ok, details: { onlyRoziTools: onlyRozi, ...reply } };
}
