// TASK-063 dev check: each agent loads only its skills, through the real app, worker process and IPC.
// Run: npx electron-vite build && node scripts/verify-skills.mjs [--claude]
//   The model is a fake OpenAI-compatible server on 127.0.0.1 (no cost, nothing leaves the PC).
//   --claude also runs one tiny builder run on the real Claude subscription (haiku) that reads its skill.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const electron = createRequire(import.meta.url)('electron');
const PORT = 9355;
const REAL = process.argv.includes('--claude');
const userData = mkdtempSync(join(tmpdir(), 'rozi-skills-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = {};
const notes = [];

// ---------- fake model ----------
let script = [];
const chats = [];
const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
const text = (t) => ({ id: 'a', object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: { role: 'assistant', content: t }, finish_reason: 'stop' }], usage });
const toolCall = (id, args) => ({ id: 'a', object: 'chat.completion', created: 0, model: 'fake', choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'skill_file', arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }], usage });
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fake' }] }));
    if (req.url === '/v1/chat/completions') {
      chats.push(JSON.parse(body || '{}'));
      return res.end(JSON.stringify(script.shift() ?? text('done')));
    }
    res.statusCode = 404;
    res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const fakeUrl = `http://127.0.0.1:${server.address().port}/v1`;

const systemOf = (chat) => chat.messages.filter((m) => m.role === 'system').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
const skillHeads = (s) => [...s.matchAll(/^## Skill: (\S+)/gm)].map((m) => m[1]).sort();
const toolsOf = (chat) => (chat.tools ?? []).map((t) => t.function?.name).sort();
const toolResults = (chat) => chat.messages.filter((m) => m.role === 'tool').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));

// ---------- app ----------
const child = spawn(electron, ['.', `--remote-debugging-port=${PORT}`], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ROZI_USER_DATA: userData, ROZI_TEST_HOOKS: '1', ROZI_TEST_TOASTS: 'fake' }, stdio: 'ignore' });
let browser;
for (let i = 0; i < 40 && !browser; i++) {
  await sleep(500);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined);
}
let page;
for (let i = 0; i < 30 && !page; i++) (page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('rozi://'))) || (await sleep(300));
await page.locator('main h1').first().waitFor();
const invoke = (ch, input) => page.evaluate(([c, i]) => window.rozi.invoke(c, i), [ch, input]);
const run = async (task) => invoke('test:agents:wait', { id: (await invoke('test:agents:start', task)).id });
const base = { slot: 'main', toolNames: [], maxSteps: 4, runTokens: 50000 };

try {
  await invoke('setup:save', { country: 'PK', payout: { localBank: true, mobileWallet: true, payoneer: false }, aiImages: false });
  const fake = await invoke('ai:providers:save', { kind: 'custom', name: 'Fake', apiKey: 'sk-test-skills-123456', baseUrl: fakeUrl, defaultModel: 'fake' });
  await invoke('ai:slots:set', { slot: 'main', value: { providerId: fake.id, modelId: 'fake' } });

  // 1. Builder: sees only frontend-design, reads it, and is refused copywriting (a Creator skill).
  script = [toolCall('c1', { skill: 'frontend-design' }), toolCall('c2', { skill: 'copywriting' }), toolCall('c3', { skill: 'frontend-design', file: '../copywriting/SKILL.md' }), text('built')];
  chats.length = 0;
  const b = await run({ ...base, agent: 'builder', system: 'You are the Builder.', prompt: 'Plan a landing page.' });
  const sys = systemOf(chats[0]);
  const results = toolResults(chats.at(-1));
  notes.push(`builder: ${JSON.stringify({ stop: b.stopReason, heads: skillHeads(sys), tools: toolsOf(chats[0]), results: results.map((r) => r.slice(0, 90)) })}`);
  checks.builderSeesOnlyItsSkill = b.stopReason === 'done' && JSON.stringify(skillHeads(sys)) === '["frontend-design"]' && JSON.stringify(toolsOf(chats[0])) === '["skill_file"]';
  checks.builderReadsItsSkill = results[0]?.includes('Ground it in the subject') === true;
  checks.builderRefusedOtherSkill = /does not have the skill \\?"copywriting/.test(results[1] ?? '') && /has no file/.test(results[2] ?? '');

  // 2. Creator: its eight skills, none of the Builder's or Planner's.
  chats.length = 0;
  script = [text('ok')];
  await run({ ...base, agent: 'creator', system: 'You are the Creator.', prompt: 'Say ok.' });
  const cHeads = skillHeads(systemOf(chats[0]));
  notes.push(`creator: ${cHeads.join(', ')}`);
  checks.creatorSeesOnlyItsSkills = JSON.stringify(cHeads) === JSON.stringify(['canvas-design', 'copywriting', 'freelance-writing', 'gumroad-listing', 'humanizer', 'pricing', 'product-marketing', 'social']);

  // 3. Support (no tools): humanizer in full, no skill_file tool.
  chats.length = 0;
  script = [text('draft')];
  await run({ ...base, agent: 'support', system: 'You are Support.', prompt: 'Draft a reply.' });
  checks.supportFullNoTool = /Humanizer: Remove AI Writing Patterns/.test(systemOf(chats[0])) && toolsOf(chats[0]).length === 0;

  // 4. An agent without skills gets none; a task that asks for another agent's skill is refused.
  chats.length = 0;
  script = [text('ok')];
  await run({ ...base, agent: 'market-finder', system: 'You are the Market Finder.', prompt: 'Say ok.' });
  checks.noSkillsForOthers = !/# Skills/.test(systemOf(chats[0])) && toolsOf(chats[0]).length === 0;
  const refused = await invoke('test:agents:start', { ...base, agent: 'builder', system: 'B.', prompt: 'x', skills: ['social'] }).then(() => 'started', (e) => String(e?.message ?? e));
  notes.push(`refused: ${refused.slice(0, 120)}`);
  checks.otherSkillRefusedAtStart = /does not have the skill "social"/.test(refused);

  // 5. --claude: a real subscription run reads its skill through the MCP tool.
  if (REAL) {
    const sub = await invoke('ai:providers:save', { kind: 'claude-subscription', name: 'Claude', baseUrl: null, defaultModel: 'claude-haiku-4-5-20251001' });
    await invoke('ai:slots:set', { slot: 'main', value: { providerId: sub.id, modelId: 'claude-haiku-4-5-20251001' } });
    const r = await run({ ...base, agent: 'builder', system: 'You are the Builder. Be brief.', prompt: 'Call skill_file with skill "frontend-design". Then reply with only the first "## " heading of that guide.', maxSteps: 4, runTokens: 60000 });
    notes.push(`claude: ${JSON.stringify({ stop: r.stopReason, text: r.text?.slice(0, 120), steps: r.steps, error: r.error })}`);
    checks.claudeReadsItsSkill = r.stopReason === 'done' && /Ground it in the subject/i.test(r.text ?? '');
  }
} finally {
  await browser.close().catch(() => {});
  child.kill();
  server.close();
}
const failed = Object.entries(checks).filter(([, v]) => !v);
for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
for (const n of notes) console.log(`     ${n}`);
console.log(`\n${Object.keys(checks).length - failed.length}/${Object.keys(checks).length} ok`);
process.exit(failed.length ? 1 : 0);
