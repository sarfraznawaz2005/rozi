// Runs inside an Electron utilityProcess (ESM). One run per process.
import { ToolLoopAgent, stepCountIs, tool, type ModelMessage } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';

type RunRequest =
  | { kind: 'p02' }
  | { kind: 'p03-start'; secret: string }
  | { kind: 'p03-resume'; secret: string; messages: ModelMessage[]; approvalId: string; approved: boolean };

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

const callAdd = {
  content: [{ type: 'tool-call' as const, toolCallId: 'call-1', toolName: 'add', input: JSON.stringify({ a: 2, b: 3 }) }],
  finishReason: { unified: 'tool-calls' as const, raw: 'tool_use' },
  usage,
  warnings: [],
};
const answer = (text: string) => ({
  content: [{ type: 'text' as const, text }],
  finishReason: { unified: 'stop' as const, raw: 'end_turn' },
  usage,
  warnings: [],
});

/** Mock model with scripted replies. No network, no API key. */
type Reply = typeof callAdd | ReturnType<typeof answer>;
function mockModel(replies: Reply[]): MockLanguageModelV4 {
  return new MockLanguageModelV4({ doGenerate: replies });
}

let toolRuns = 0;
const tools = {
  add: tool({
    description: 'Add two numbers',
    inputSchema: z.object({ a: z.number(), b: z.number() }),
    execute: async ({ a, b }) => {
      toolRuns++;
      return { sum: a + b };
    },
  }),
};

async function handle(req: RunRequest): Promise<Record<string, unknown>> {
  const prompt = 'What is 2 + 3? Use the add tool.';
  if (req.kind === 'p02') {
    const agent = new ToolLoopAgent({ model: mockModel([callAdd, answer('The sum is 5.')]), tools, stopWhen: stepCountIs(5), toolApproval: { add: 'approved' } });
    const r = await agent.generate({ prompt });
    const toolResults = r.steps.flatMap((s) => s.toolResults.map((t) => ({ tool: t.toolName, output: t.output })));
    return { text: r.text, steps: r.steps.length, toolRuns, toolResults, pid: process.pid };
  }
  if (req.kind === 'p03-start') {
    // The tool needs owner approval, so the run must stop before the tool runs.
    const agent = new ToolLoopAgent({
      model: mockModel([callAdd]),
      tools,
      stopWhen: stepCountIs(5),
      toolApproval: { add: 'user-approval' },
      experimental_toolApprovalSecret: req.secret,
    });
    const r = await agent.generate({ prompt });
    const messages: ModelMessage[] = [{ role: 'user', content: prompt }, ...r.responseMessages];
    const requests = r.responseMessages.flatMap((m) =>
      m.role === 'assistant' && Array.isArray(m.content) ? m.content.filter((p) => p.type === 'tool-approval-request') : [],
    );
    return { toolRuns, finishReason: r.finishReason, messages, approvalIds: requests.map((p) => p.approvalId), pid: process.pid };
  }
  if (req.kind === 'p03-resume') {
    const agent = new ToolLoopAgent({
      model: mockModel([answer(req.approved ? 'The sum is 5.' : 'The owner denied the tool, so nothing was done.')]),
      tools,
      stopWhen: stepCountIs(5),
      toolApproval: { add: 'user-approval' },
      experimental_toolApprovalSecret: req.secret,
    });
    const messages: ModelMessage[] = [
      ...req.messages,
      { role: 'tool', content: [{ type: 'tool-approval-response', approvalId: req.approvalId, approved: req.approved }] },
    ];
    const r = await agent.generate({ messages });
    // Approved tools run before the first step, so their results are in the response messages.
    const toolResults = r.responseMessages.flatMap((m) =>
      m.role === 'tool'
        ? m.content.flatMap((p) => (p.type === 'tool-result' ? [{ tool: p.toolName, output: (p.output as { value?: unknown }).value }] : []))
        : [],
    );
    return { toolRuns, text: r.text, toolResults, pid: process.pid };
  }
  throw new Error(`unknown request ${JSON.stringify(req)}`);
}

process.parentPort.on('message', (e) => {
  const req = e.data as RunRequest;
  handle(req)
    .then((result) => process.parentPort.postMessage({ ok: true, result }))
    .catch((err: unknown) =>
      process.parentPort.postMessage({ ok: false, error: err instanceof Error ? (err.stack ?? err.message) : String(err) }),
    );
});
process.parentPort.postMessage({ ready: true });
