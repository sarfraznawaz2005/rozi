// SubscriptionRunner spike. Runs in a utilityProcess (ESM).
// Uses the owner's own signed-in Claude program. Rozi code never reads credential files.
import { createSdkMcpServer, query, tool } from '@anthropic-ai/claude-agent-sdk';
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { z } from 'zod';

const requireFromHere = createRequire(import.meta.url);

/** Path to the bundled claude.exe. In a packaged app it lives in app.asar.unpacked. */
function claudeExe(): string {
  const sdkEntry = requireFromHere.resolve('@anthropic-ai/claude-agent-sdk');
  const fromSdk = createRequire(sdkEntry);
  const pkg = fromSdk.resolve('@anthropic-ai/claude-agent-sdk-win32-x64/package.json');
  return join(dirname(pkg), 'claude.exe').replace(`app.asar${sep}`, `app.asar.unpacked${sep}`);
}

// Every built-in tool name we know of goes in disallowedTools too, as a second lock.
const BUILT_INS = [
  'Agent', 'Task', 'Bash', 'BashOutput', 'KillShell', 'Edit', 'MultiEdit', 'Write', 'Read', 'Glob', 'Grep', 'LS',
  'NotebookEdit', 'NotebookRead', 'WebFetch', 'WebSearch', 'TodoWrite', 'ExitPlanMode', 'Skill', 'SlashCommand',
  'ListMcpResources', 'ReadMcpResource', 'AskUserQuestion', 'Monitor', 'ToolSearch',
];

async function run(): Promise<Record<string, unknown>> {
  let toolRuns = 0;
  const app = createSdkMcpServer({
    name: 'app',
    version: '0.0.1',
    tools: [
      tool('add', 'Add two numbers', { a: z.number(), b: z.number() }, async ({ a, b }) => {
        toolRuns++;
        return { content: [{ type: 'text', text: String(a + b) }] };
      }),
    ],
  });

  // Empty working folder: no project files, no CLAUDE.md.
  const cwd = mkdtempSync(join(tmpdir(), 'rozi-sub-'));
  // Remove API key variables so the run uses the subscription, never paid API billing.
  const env: Record<string, string | undefined> = { ...process.env };
  delete env['ANTHROPIC_API_KEY'];
  delete env['ANTHROPIC_AUTH_TOKEN'];

  const exe = claudeExe();
  const rateLimitEvents: unknown[] = [];
  let init: { tools?: string[]; mcp_servers?: unknown; apiKeySource?: string; model?: string; permissionMode?: string } | null = null;
  let resultText = '';
  let resultInfo: Record<string, unknown> = {};

  const q = query({
    prompt: 'Use the add tool to add 2 and 3. Then reply with only the number.',
    options: {
      pathToClaudeCodeExecutable: exe,
      cwd,
      env,
      model: 'haiku',
      maxTurns: 4,
      settingSources: [],
      strictMcpConfig: true,
      permissionMode: 'dontAsk',
      tools: [],
      allowedTools: ['mcp__app__*'],
      disallowedTools: BUILT_INS,
      mcpServers: { app },
      systemPrompt: 'You are a test agent. Use only the tools you are given.',
    },
  });

  for await (const m of q) {
    if (m.type === 'system' && m.subtype === 'init') init = m;
    if (m.type === 'rate_limit_event') {
      rateLimitEvents.push(m.rate_limit_info);
      process.parentPort.postMessage({ queueEvent: 'rate_limit', info: m.rate_limit_info });
    }
    if (m.type === 'result') {
      resultText = m.subtype === 'success' ? m.result : '';
      resultInfo = { subtype: m.subtype, num_turns: m.num_turns, is_error: m.is_error };
    }
  }

  return {
    exe,
    exeInUnpacked: exe.includes('app.asar.unpacked'),
    initTools: init?.tools,
    mcpServers: init?.mcp_servers,
    apiKeySource: init?.apiKeySource,
    model: init?.model,
    permissionMode: init?.permissionMode,
    toolRuns,
    resultText,
    resultInfo,
    rateLimitEvents,
  };
}

process.parentPort.on('message', () => {
  run()
    .then((result) => process.parentPort.postMessage({ ok: true, result }))
    .catch((err: unknown) =>
      process.parentPort.postMessage({ ok: false, error: err instanceof Error ? (err.stack ?? err.message) : String(err) }),
    );
});
process.parentPort.postMessage({ ready: true });
