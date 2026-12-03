import { utilityProcess } from 'electron';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestResult } from './harness';

const here = fileURLToPath(new URL('.', import.meta.url));

type WorkerReply = { ok: boolean; result?: Record<string, unknown>; error?: string };

/** Starts one agent worker, sends one request, returns its reply, then ends the worker. */
export function runInWorker(
  request: unknown,
  timeoutMs = 60_000,
  entry = 'agent-worker.js',
): Promise<WorkerReply & { workerPid?: number; queue: unknown[] }> {
  return new Promise((resolve, reject) => {
    const child = utilityProcess.fork(join(here, entry), [], { serviceName: 'rozi-agent', stdio: 'pipe' });
    let stderr = '';
    const queue: unknown[] = []; // events the worker sends while it runs, such as rate limits
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`worker timeout. stderr: ${stderr}`));
    }, timeoutMs);
    child.on('message', (msg: { ready?: boolean; queueEvent?: string } & WorkerReply) => {
      if (msg.ready) {
        child.postMessage(request);
        return;
      }
      if (msg.queueEvent) {
        queue.push(msg);
        return;
      }
      clearTimeout(timer);
      const workerPid = child.pid;
      child.kill();
      resolve({ ...msg, workerPid, queue });
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`worker exited early with ${code}. stderr: ${stderr}`));
    });
  });
}

export async function agentTest(): Promise<TestResult> {
  const reply = await runInWorker({ kind: 'p02' });
  const r = reply.result ?? {};
  const toolResults = (r['toolResults'] as { tool: string; output: { sum: number } }[] | undefined) ?? [];
  const ok =
    reply.ok &&
    r['text'] === 'The sum is 5.' &&
    r['toolRuns'] === 1 &&
    toolResults.length === 1 &&
    toolResults[0]?.output.sum === 5 &&
    r['pid'] !== process.pid;
  return { ok, details: { mainPid: process.pid, ...reply } };
}
