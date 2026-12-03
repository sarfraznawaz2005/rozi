// Runs Phase 0 tests inside the INSTALLED app.
// Usage: node scripts/itest.mjs [--build] <test> [<test> ...]
//   --build  rebuilds the NSIS installer and reinstalls it silently first.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const build = args.includes('--build');
const tests = args.filter((a) => !a.startsWith('--'));
const extra = args.filter((a) => a.startsWith('--rozi-'));

const exe = join(process.env.LOCALAPPDATA, 'Programs', 'rozi-spike', 'Rozi Spike.exe');
const results = join(process.env.APPDATA, 'Rozi Spike', 'test-results'); // userData uses productName

function sh(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, { stdio: 'inherit', shell: false, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${cmdArgs.join(' ')} failed with ${r.status}`);
}

if (build) {
  sh(process.execPath, ['node_modules/electron-vite/bin/electron-vite.js', 'build']);
  sh(process.execPath, ['node_modules/electron-builder/cli.js', '--win', 'nsis', '--publish', 'never', '--config', 'electron-builder.yml']);
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  sh(join('dist', `${pkg.productName} Setup ${pkg.version}.exe`), ['/S']);
}

if (!existsSync(exe)) throw new Error(`installed app not found: ${exe}`);

let failed = 0;
for (const t of tests) {
  const out = join(results, `${t}.json`);
  rmSync(out, { force: true });
  const r = spawnSync(exe, [`--rozi-test=${t}`, ...extra], { stdio: 'inherit', timeout: t === "p06sleep" ? 1_500_000 : ["p04a", "p04b", "p05a"].includes(t) ? 420_000 : 120_000 });
  const text = existsSync(out) ? readFileSync(out, 'utf8') : `{"test":"${t}","ok":false,"details":{"error":"no result file","exit":${r.status}}}`;
  const res = JSON.parse(text);
  if (!res.ok) failed++;
  console.log(`\n=== ${t}: ${res.ok ? 'PASS' : 'FAIL'} (exit ${r.status}) ===`);
  console.log(JSON.stringify(res, null, 2));
}
process.exit(failed ? 1 : 0);
