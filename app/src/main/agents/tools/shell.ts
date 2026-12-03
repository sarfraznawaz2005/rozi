import { spawn } from "node:child_process";
import { z } from "zod";
import type { ShellMode } from "@shared/ipc/settings";
import { redact } from "../../security/redact";
import { defineTool, markShellTool, SHELL_TOOL, type ToolContext, type ToolDef } from "./registry";

/**
 * run_shell: one PowerShell command in the run's work folder (owner-approved addition, PLAN section 10a).
 *
 * The owner's "Shell commands" setting decides:
 * - off:    agents do not get the tool; a call that still arrives is refused.
 * - ask:    every command waits for the owner's yes (default).
 * - always: commands run without asking, EXCEPT when the run has read outside content
 *           (web, email, files) or the command looks risky. Then Rozi asks.
 *
 * Other guards: work folder only as the start folder, secret environment variables removed,
 * time limit, output size limit, output redacted and wrapped as untrusted, process tree killed on stop.
 * The risky-command list is a backstop, not a sandbox: in "always" mode a command can still do harm.
 */

const MAX_OUTPUT = 20_000;

/** Commands that always ask, even in "always" mode. Case-insensitive. */
const RISKY: { re: RegExp; why: string }[] = [
	{ re: /\b(remove-item|rm|rmdir|rd|del|erase|ri)\b/i, why: "deletes files" },
	{ re: /\b(format|diskpart|bcdedit|cipher\s+\/w|vssadmin|wbadmin)\b/i, why: "changes disks or system start-up" },
	{ re: /\b(reg(\.exe)?\s+(add|delete|import)|set-itemproperty|new-itemproperty|remove-itemproperty)\b|hk(lm|cu):/i, why: "changes the registry" },
	{ re: /\b(invoke-expression|iex)\b|\|\s*(iex|powershell|pwsh|cmd)\b|-encodedcommand|\s-enc\s/i, why: "runs text as code" },
	{ re: /\b(invoke-webrequest|iwr|invoke-restmethod|irm|curl|wget|start-bitstransfer|certutil)\b/i, why: "downloads or uploads data" },
	{ re: /\b(set-executionpolicy|start-process\b[^\n]*-verb\s+runas|runas|sudo)\b/i, why: "changes security or asks for admin rights" },
	{ re: /\b(shutdown|restart-computer|stop-computer|logoff)\b/i, why: "turns off or restarts the PC" },
	{ re: /\b(schtasks|new-scheduledtask|register-scheduledtask|new-service|sc(\.exe)?\s+create)\b/i, why: "adds a task or service that keeps running" },
	{ re: /\b(stop-process|taskkill|kill)\b/i, why: "stops programs" },
	{ re: /\.ssh|\.aws|\.azure|\.claude|\.credentials|\.env\b|\.pem\b|\.key\b|\.pfx\b|\.p12\b|cookies|login data|user data|appdata[\\/]+(roaming|local)[\\/]+rozi|keychain|vault|password|secret|token/i, why: "touches keys, logins, cookies or Rozi's data" },
	{ re: /\b(git\s+push|git\s+commit|npm\s+publish|pnpm\s+publish)\b/i, why: "publishes or changes shared code" },
	{ re: /\b(send-mailmessage|smtp)\b/i, why: "sends email" },
];

export function riskOf(command: string): string | null {
	for (const r of RISKY) if (r.re.test(command)) return r.why;
	return null;
}

/** Environment for commands: no API keys, tokens or passwords from Rozi's own environment. */
export function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(env)) {
		if (/key|token|secret|password|passwd|credential|auth|cookie|session/i.test(k)) continue;
		if (/^(ELECTRON_|ROZI_|NODE_OPTIONS$)/i.test(k)) continue;
		out[k] = v;
	}
	return out;
}

const Input = z.object({
	command: z.string().trim().min(1).max(4000).describe("One PowerShell command. It starts in the run's work folder."),
	reason: z.string().trim().min(3).max(300).describe("Why the command is needed, in one sentence. The owner sees this."),
	timeoutSeconds: z.number().int().min(1).max(600).optional().describe("Time limit. Default 120."),
});

export type ShellRun = (cmd: string, opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal: AbortSignal }) => Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>;

/** Runs PowerShell with no profile and no prompts. Kills the whole process tree on stop or time-out. */
export const runPowerShell: ShellRun = (cmd, opts) =>
	new Promise((resolve, reject) => {
		const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", cmd], { cwd: opts.cwd, env: opts.env, windowsHide: true });
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const add = (buf: string, chunk: Buffer) => (buf.length < MAX_OUTPUT ? buf + chunk.toString("utf8") : buf);
		child.stdout.on("data", (c: Buffer) => (stdout = add(stdout, c)));
		child.stderr.on("data", (c: Buffer) => (stderr = add(stderr, c)));
		const killTree = () => {
			if (child.pid) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }).on("error", () => child.kill());
		};
		const timer = setTimeout(() => {
			timedOut = true;
			killTree();
		}, opts.timeoutMs);
		const onAbort = () => killTree();
		opts.signal.addEventListener("abort", onAbort, { once: true });
		child.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			opts.signal.removeEventListener("abort", onAbort);
			resolve({ exitCode: code, stdout: stdout.slice(0, MAX_OUTPUT), stderr: stderr.slice(0, MAX_OUTPUT), timedOut });
		});
	});

/** The shell tool. `mode` is read on every call, so a change in Settings counts at once, also in a running agent. */
export function shellTool(deps: { mode: () => ShellMode; run?: ShellRun }): ToolDef<typeof Input> {
	const run = deps.run ?? runPowerShell;
	return defineTool(
		markShellTool({
			name: SHELL_TOOL,
			description: "Run one PowerShell command on the owner's Windows PC, in the run's work folder. Give a short reason. Use it only when no other tool can do the job.",
			input: Input,
			timeoutMs: 610_000,
			// Output is wrapped as untrusted, but does not taint the run: risky commands (downloads, for example) ask anyway.
			untrustedOutput: { source: () => "shell", taints: false },
			approval: (input, ctx: ToolContext) => {
				const mode = deps.mode();
				if (mode === "off") return { need: "deny", reason: "Shell commands are off in Settings." };
				if (mode === "ask") return { need: "owner", reason: input.reason };
				const risk = riskOf(input.command);
				if (risk) return { need: "owner", reason: `This command ${risk}.` };
				if (ctx.taint.untrusted) return { need: "owner", reason: `This run read outside content (${ctx.taint.sources.join(", ")}), so Rozi asks before any command.` };
				return { need: "none" };
			},
			handler: async (input, ctx) => {
				// Checked again here: the setting can change between the approval and the run.
				if (deps.mode() === "off") throw new Error("Shell commands are off in Settings.");
				if (!ctx.workdir) throw new Error("This run has no work folder, so it cannot run commands.");
				const r = await run(input.command, { cwd: ctx.workdir, env: cleanEnv(process.env), timeoutMs: (input.timeoutSeconds ?? 120) * 1000, signal: ctx.signal });
				return { exitCode: r.exitCode, timedOut: r.timedOut, stdout: redact(r.stdout), stderr: redact(r.stderr) };
			},
		}),
	);
}
