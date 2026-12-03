import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const shared = { '@shared': resolve('src/shared') };

// ROZI_EDITION=public builds Rozi for other people: no Claude subscription, no Claude Agent SDK code.
const edition = process.env.ROZI_EDITION === 'public' ? 'public' : 'personal';
const define = { __ROZI_EDITION__: JSON.stringify(edition) };
// Dev only: ROZI_AI_DEVTOOLS=1 builds in the AI SDK DevTools hook (src/main/dev/ai-devtools-on.ts). Never set for an installer.
const devtools = process.env.ROZI_AI_DEVTOOLS === '1' ? 'on' : 'off';

export default defineConfig({
  main: {
    define,
    resolve: { alias: { ...shared, '@edition': resolve(`src/main/edition/${edition}.ts`), '@ai-devtools': resolve(`src/main/dev/ai-devtools-${devtools}.ts`) } },
    // agent-worker: one utilityProcess per agent run (src/main/agents/host.ts).
    // browser-host: one utilityProcess per open website profile (src/main/browser/index.ts).
    build: { rolldownOptions: { input: { index: resolve('src/main/index.ts'), 'agent-worker': resolve('src/main/agents/worker/entry.ts'), 'browser-host': resolve('src/main/browser/host-entry.ts') } } },
  },
  preload: {
    define,
    resolve: { alias: shared },
    // Sandboxed preloads must be CommonJS (Phase 0 finding).
    build: { rolldownOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } } },
  },
  renderer: {
    root: resolve('src/renderer'),
    define,
    resolve: { alias: { ...shared, '@renderer': resolve('src/renderer/src') } },
    plugins: [react(), tailwindcss()],
    // electron-vite does not minify the renderer by default. Minified: smaller asar, faster first paint.
    build: { minify: true },
  },
});
