import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Tests use the personal build. tests/edition.test.ts checks the public one.
  resolve: { alias: { '@shared': resolve('src/shared'), '@edition': resolve('src/main/edition/personal.ts'), '@ai-devtools': resolve('src/main/dev/ai-devtools-off.ts') } },
  test: { include: ['tests/**/*.test.ts'], environment: 'node' },
});
