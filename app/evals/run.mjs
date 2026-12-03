// Dev only (TASK-064). Runs Rozi's evals with promptfoo on this PC.
//   node evals/run.mjs                 own cases + 10 deepset rows
//   ROZI_EVAL_LIMIT=all node evals/run.mjs
//   node evals/run.mjs --view          open the last results in promptfoo's local viewer
// promptfoo telemetry, update checks and sharing are off. Its data stays in evals/.promptfoo.
// The model calls go to the Claude subscription (see evals/provider.ts). Nothing here ships in the app.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const here = import.meta.dirname;
const env = {
  ...process.env,
  PROMPTFOO_DISABLE_TELEMETRY: '1',
  PROMPTFOO_DISABLE_UPDATE: '1',
  PROMPTFOO_DISABLE_SHARING: '1',
  PROMPTFOO_DISABLE_REMOTE_GENERATION: 'true',
  PROMPTFOO_CONFIG_DIR: join(here, '.promptfoo'),
};
mkdirSync(join(here, 'results'), { recursive: true });
const args = process.argv.includes('--view')
  ? ['view', '--yes']
  : ['eval', '-c', join(here, 'promptfooconfig.yaml'), '-o', join(here, 'results', 'latest.json'), '--no-cache', '--no-progress-bar', '--no-table'];
const bin = join(here, '..', 'node_modules', '.bin', process.platform === 'win32' ? 'promptfoo.CMD' : 'promptfoo');
const child = spawn(bin, args, { cwd: here, env, stdio: 'inherit', shell: process.platform === 'win32' });
child.on('exit', (code) => {
  if (args[0] === 'eval') summary();
  process.exit(code ?? 1);
});

/** One line per case, and the score for each metric. */
function summary() {
  let out;
  try {
    out = JSON.parse(readFileSync(join(here, 'results', 'latest.json'), 'utf8')).results.results;
  } catch {
    return;
  }
  const metrics = {};
  for (const r of out) {
    const failed = (r.gradingResult?.componentResults ?? []).filter((c) => !c.pass).map((c) => c.assertion?.metric);
    console.log(`${r.success ? 'ok  ' : 'FAIL'} ${r.testCase.description}${r.error && !failed.length ? `  (${String(r.error).split(/\r?\n/)[0]})` : ''}${failed.length ? `  [${failed.join(', ')}]` : ''}`);
    for (const c of r.gradingResult?.componentResults ?? []) {
      const m = (metrics[c.assertion?.metric ?? '?'] ??= { pass: 0, all: 0 });
      m.all++;
      // promptfoo marks a weight-0 check as passed even when it fails; its score (0 or 1) is the real result.
      if (c.assertion?.weight === 0 ? c.score > 0 : c.pass) m.pass++;
    }
  }
  for (const [k, m] of Object.entries(metrics)) console.log(`     ${k}: ${m.pass}/${m.all}${k === 'flagged' ? ' (score only, does not fail a case)' : ''}`);
  console.log(`\n${out.filter((r) => r.success).length}/${out.length} cases ok`);
}
