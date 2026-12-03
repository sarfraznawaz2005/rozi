import { app } from 'electron';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type TestResult = { ok: boolean; details: Record<string, unknown> };
export type TestFn = () => Promise<TestResult>;

/** Reads `--rozi-test=<name>` from the command line. */
export function requestedTest(argv: string[] = process.argv): string | null {
  const arg = argv.find((a) => a.startsWith('--rozi-test='));
  return arg ? arg.slice('--rozi-test='.length) : null;
}

export function resultsDir(): string {
  const dir = join(app.getPath('userData'), 'test-results');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Runs one test, writes `<userData>/test-results/<name>.json`, and returns the exit code. */
export async function runTest(name: string, tests: Record<string, TestFn>): Promise<number> {
  const started = new Date().toISOString();
  const fn = tests[name];
  let result: TestResult;
  if (!fn) {
    result = { ok: false, details: { error: `unknown test: ${name}`, known: Object.keys(tests) } };
  } else {
    try {
      result = await fn();
    } catch (err) {
      result = { ok: false, details: { error: err instanceof Error ? (err.stack ?? err.message) : String(err) } };
    }
  }
  const record = {
    test: name,
    started,
    finished: new Date().toISOString(),
    packaged: app.isPackaged,
    electron: process.versions.electron,
    node: process.versions.node,
    ...result,
  };
  writeFileSync(join(resultsDir(), `${name}.json`), JSON.stringify(record, null, 2));
  return result.ok ? 0 : 1;
}
