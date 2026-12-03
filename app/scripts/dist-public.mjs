// Builds the public Rozi installer: no Claude subscription, no Claude Agent SDK.
// Run: node scripts/dist-public.mjs [--dir]   (--dir: unpacked app only, no installer)
import { execSync } from "node:child_process";

const run = (cmd, env = {}) => execSync(cmd, { stdio: "inherit", env: { ...process.env, ...env } });
const dirOnly = process.argv.includes("--dir");
run("npx tsc --noEmit -p tsconfig.json");
run("npx electron-vite build", { ROZI_EDITION: "public" });
// The Electron zip download from GitHub timed out before (TASK-090): use the same version from node_modules.
run(`npx electron-builder --win ${dirOnly ? "--dir" : "nsis"} --publish never --config electron-builder.public.yml -c.electronDist=node_modules/electron/dist`);
