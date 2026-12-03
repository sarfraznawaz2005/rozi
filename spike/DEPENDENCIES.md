# Rozi dependency check (TASK-042)

Checked on npm on 2026-11-05. Columns: newest version, license, last npm change, install scripts.

Packaging result: **all pass** (2026-11-05). The owner approved the install. Test P12 loads all 31 runtime packages in the installed app and runs real round trips. Result: `%APPDATA%/Rozi Spike/test-results/p12.json`.

## App runtime (ship inside Rozi)

| Package | Version | License | Install scripts | Use |
|---|---|---|---|---|
| react, react-dom | 19.3.1 | MIT | none | UI |
| radix-ui | 1.8.1 | MIT | none | UI parts |
| @tanstack/react-router | 1.170.46 | MIT | none | Pages |
| @tanstack/react-query | 5.106.1 | MIT | none | Data loading |
| zustand | 5.0.16 | MIT | none | UI state |
| recharts | 3.10.1 | MIT | none | Charts |
| ai-sdk-ollama | 4.6.2 | MIT | none | Local AI |
| @ai-sdk/anthropic | 4.0.97 | Apache-2.0 | none | Claude API key |
| @ai-sdk/openai | 4.0.109 | Apache-2.0 | none | OpenAI and compatible providers |
| @ai-sdk/google | 4.0.112 | Apache-2.0 | none | Gemini |
| @ai-sdk/mcp | 2.0.91 | Apache-2.0 | none | MCP tools |
| linkedom | 0.18.15 | ISC | none | Page reading |
| @mozilla/readability | 0.6.0 | Apache-2.0 | none | Page reading (last release 2025-03; stable, low risk) |
| turndown | 7.2.5 | MIT | none | HTML to Markdown |
| dompurify | 3.4.17 | MPL-2.0 or Apache-2.0 | none | Clean email HTML |
| mammoth | 1.13.0 | BSD-2-Clause | none | Read DOCX |
| docx | 9.15.2 | MIT | none | Write DOCX |
| unpdf | 2.1.0 | MIT | none | Read PDF |
| read-excel-file | 9.3.14 | MIT | none | Read Excel |
| write-excel-file | 4.1.1 | MIT | none | Write Excel |
| lucide-static | 1.69.0 | ISC | none | Icons |
| qrcode-generator | 2.0.4 | MIT | none | Link QR codes |
| @openredaction/core | 1.1.5 | MIT | none | Personal data filter |
| tesseract.js | 7.0.0 | Apache-2.0 | `opencollective-postinstall` (a donation message only; pnpm blocks it) | Optional scan reading |
| chrome-devtools-mcp | 1.12.0 | Apache-2.0 | none | Browser fallback (decide after P04) |

Docx, xlsx, and pdf set picked: `mammoth` + `docx`, `read-excel-file` + `write-excel-file`, `unpdf` for reading, Chromium `printToPDF` for writing (P10 passed).

## Build and dev only (not shipped)

| Package | Version | License | Install scripts | Use |
|---|---|---|---|---|
| @vitejs/plugin-react | 6.2.1 | MIT | none | React build |
| tailwindcss, @tailwindcss/vite | 4.3.4 | MIT | none | Styles |
| promptfoo | 0.125.1 | MIT | none at top level | Prompt and injection tests. Run with `PROMPTFOO_DISABLE_TELEMETRY=1` |
| @ai-sdk/devtools | 1.0.66 | Apache-2.0 | none | Agent debugging |

## Not needed

- `better-sqlite3` 13.0.3: fallback only. P01 proved `node:sqlite` works, so it is not installed.

## Version changes from the plan

- Electron 45.2.3, not 45.2.0 (newer patch).
- linkedom 0.18.15, turndown 7.2.5, docx 9.15.2, lucide-static 1.69.0, @ai-sdk/devtools 1.0.66: newer patches than the plan listed.
- google-auth-library 11.3.3 (plan said 11.3.2).

## Packaging test results (P12, installed app)

| Check | Result |
|---|---|
| All 31 runtime packages load in the packaged main process | Pass |
| `docx` writes a file, `mammoth` reads back English and Urdu | Pass |
| `write-excel-file` writes, `read-excel-file` reads back the price 500 | Pass (API is `writeExcelFile(data).toBuffer()` in v4) |
| `unpdf` reads text from the P10 PDF | Pass |
| `linkedom` + `@mozilla/readability` + `turndown` turn a page into Markdown | Pass |
| `dompurify` in a sandboxed Chromium page removes script, onerror, javascript: links, and images | Pass |
| `qrcode-generator`, `lucide-static` | Pass |
| `@openredaction/core` on a Pakistan sample | Pass with gaps (below) |

## Findings that change the build

1. **DOMPurify on linkedom is not safe.** It returns dangerous HTML unchanged (`unchanged: true`). Email HTML must be cleaned only in a sandboxed Chromium page, never in the main process with linkedom.
2. **openredaction gaps:** it skips `example.com` on purpose; it masks a Pakistan mobile as "PHONE_UK" or "TWITTER_ID" and can leave the `0300` prefix visible; it does not find CNIC numbers. Rozi's own CNIC and Pakistan phone rules (already in the plan) are required, and they must run first.
3. **pnpm and electron-builder:** peer packages that pnpm installs by itself are not copied into the installer. `recharts` failed with "Cannot find module 'react-is'". Fix: list `react-is` 19.3.1 directly. In Phase 1, UI packages are bundled by Vite into the window code, so this matters less.
4. **@openredaction/core** expects tesseract.js 5 as an optional peer; we have 7. Its OCR path is not used. Rozi calls tesseract.js directly.
5. **Installer size:** about 285 MB with every package. Most is `claude.exe` (Claude Agent SDK). A public build without SubscriptionRunner is much smaller.
6. **turndown** has no types in the package. A small local type file is in `src/types/turndown.d.ts`, so no `@types` package is needed.
