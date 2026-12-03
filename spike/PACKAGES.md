# Phase 0 spike: package list for owner review

Checked on npm on 2026-11-05. Nothing is installed yet.

Package manager: `pnpm` 10.18.0 (already on this PC). pnpm does not run install scripts unless a package is on an allowlist. The allowlist is only `electron` (downloads the Electron program from GitHub) and `esbuild` (used by Vite, downloads its program).

## Needed for TASK-030 (spike app and installer)

| Package | Version | License | Why |
|---|---|---|---|
| electron | 45.2.3 | MIT | App runtime. 45.2.3 is the newest 45.x patch; the plan said 45.2.0 |
| electron-vite | 6.0.0 | MIT | Build tool for main, preload, and window code |
| vite | 8.3.6 | MIT | Needed by electron-vite (peer: vite 6, 7, or 8) |
| electron-builder | 26.18.0 | MIT | Makes the NSIS installer. It downloads NSIS tools from GitHub at build time |
| typescript | 6.0.3 | Apache-2.0 | Newest 6.0.x. TypeScript 7 is out, but the plan keeps 6 |
| @types/node | 26.6.6 | MIT | Node types |

All are dev-only. None ships inside the app except Electron itself.

## Needed later in Phase 0 (asked now so you approve once)

| Package | Version | License | Test | Why |
|---|---|---|---|---|
| ai | 7.0.163 | Apache-2.0 | P02, P03 | ToolLoopAgent. Tests use the built-in mock model, so no API key and no cost |
| zod | 4.6.7 | MIT | P02 | Tool input checks |
| playwright-core | 1.64.1 | Apache-2.0 | P04 | Drives installed Chrome. No browser download, no stealth |
| croner | 11.0.0 | MIT | P06 | Schedules |
| @googleapis/gmail | 22.0.2 | Apache-2.0 | P08 | Gmail sign-in test. No mail is sent |
| google-auth-library | 11.3.3 | Apache-2.0 | P08 | Loopback and PKCE sign-in |
| @anthropic-ai/claude-agent-sdk | 0.3.318 | Anthropic terms (not open source) | P09 | SubscriptionRunner test. Personal build only |
| @fontsource/noto-nastaliq-urdu | 5.3.0 | OFL-1.1 | P10 | Urdu font |

No package in this list is new to the plan. All are from their official publishers.

## Outside downloads during install and build

- Electron program: from GitHub (electron/electron releases).
- esbuild program: from npm.
- NSIS and winCodeSign tools: from GitHub (electron-userland/electron-builder-binaries), at first build.

## Install result (2026-11-05)

- All 14 packages installed with `pnpm add --save-exact`. Exact versions are in `package.json` and `pnpm-lock.yaml`.
- esbuild is not used: Vite 8 uses Rolldown, which ships as a normal npm package.
- Electron 45 has no install script. It downloads its program on first use. I ran `node node_modules/electron/install.js` once. The first try failed on a slow link; the retry worked.
- pnpm skipped the `electron-winstaller` script. That is for Squirrel installers, which Rozi does not use.
- `electron-builder` 26.18.0 fails at the end with "Cannot read properties of null (reading 'provider')" unless `publish: null` is set. It is set in `electron-builder.yml`.
- The installer is about 250 MB. Most of it is `claude.exe` from the Claude Agent SDK, unpacked from asar. Phase 0 test P09 uses it.
