import { z } from "zod";
import { redact } from "../../security/redact";
import type { ProgressGuard } from "../progress";
import { wrapUntrusted } from "./untrusted";

/**
 * One tool list for both agent runners (PLAN section 10, "Agent runner").
 * A tool is defined once here. ai-sdk.ts turns it into AI SDK tools (ApiRunner),
 * claude-sdk.ts into an in-process MCP server (SubscriptionRunner).
 *
 * Rules enforced by code:
 * - No payment (also no payment QR), email-send or image tool can be registered (PLAN sections 1, 3, 7).
 * - The only shell tool is run_shell from shell.ts, behind the owner's Shell commands setting.
 * - Every call is checked against the tool's Zod schema again before the handler runs.
 * - A call that needs approval never runs without the owner's yes.
 * - Output from outside (untrustedOutput) is wrapped in coded tags and taints the run.
 * - Each agent gets only the tools named for its job (pick), at most MAX_TOOLS_PER_AGENT.
 */

/** none: runs. owner: waits for the owner's yes. deny: refused without asking (for example a setting is off). */
export type ApprovalNeed = "none" | "owner" | "deny";

export interface ToolContext {
	/** Run id, for logs and checkpoints. */
	runId: string;
	/** Agent name, e.g. "market-finder". */
	agent: string;
	/** Stops the tool when the run is cancelled ("Stop all"). */
	signal: AbortSignal;
	/** Random per-run code for untrusted-content tags (untrusted.ts). */
	code: string;
	/** Set once the run has read outside content. Risky tools then ask the owner. Shared and mutable. */
	taint: { untrusted: boolean; sources: string[] };
	/** The run's work folder. Tools that touch files stay inside it. */
	workdir?: string;
	/**
	 * Asks the owner before a call that needs approval (SubscriptionRunner path, TASK-218). The answer may carry the
	 * owner's note (with a yes) or reason (with a no). Missing means no one can approve, so such calls are refused.
	 */
	approve?: (call: { tool: string; input: unknown; reason?: string }) => Promise<OwnerAnswer>;
	/** Loop breaker and artifact count of the run (progress.ts). */
	progress?: ProgressGuard;
	/** The owner's note that came with the yes for this call (ask_owner, TASK-098). */
	ownerNote?: string;
	/** Owner notes by tool call id, from the answers this run resumed with (ApiRunner). */
	ownerNotes?: Record<string, string>;
	/** Told after every tool call, for the Activity Log (TASK-099). Must not throw. */
	onToolDone?: (call: ToolDone) => void;
}

/** The owner's answer to one call. `true`/`false` is a plain yes or no. */
export type OwnerAnswer = boolean | { approved: boolean; reason?: string };

/** The host's reply to an "approve" call, read strictly: anything but a clear yes is a no (fail closed). */
export function toOwnerAnswer(r: unknown): OwnerAnswer {
	if (r === true) return true;
	const o = r && typeof r === "object" ? (r as { approved?: unknown; reason?: unknown }) : null;
	const reason = typeof o?.reason === "string" ? { reason: o.reason } : {};
	return { approved: o?.approved === true, ...reason };
}

/**
 * How long one call may wait for the owner while the run is live (TASK-218). Long enough for a sign-in or a
 * captcha; after it the run stops as "needs_approval", frees the queue, and the card stays.
 */
export const OWNER_WAIT_MS = 30 * 60_000;

/** One finished tool call, as the Activity Log sees it. */
export interface ToolDone {
	tool: string;
	input: unknown;
	ok: boolean;
	error?: string;
}

export interface ToolDef<S extends z.ZodObject = z.ZodObject> {
	/** snake_case, 2-40 characters. The model sees this name. */
	name: string;
	/** What the tool does, for the model. One or two sentences. */
	description: string;
	input: S;
	/** Fixed, or decided per call (the shell tool reads the setting and the run's taint). */
	approval: ApprovalNeed | ((input: z.output<S>, ctx: ToolContext) => { need: ApprovalNeed; reason?: string });
	/** The result is outside content (web, email, files): wrap it and taint the run. */
	untrustedOutput?: { source: (input: z.output<S>) => string; /** Default true. */ taints?: boolean };
	/**
	 * The tool makes an artifact: something the run keeps (a saved lead, idea, draft...).
	 * An agent with such tools stops after some steps in a row without one (progress.ts).
	 * A function decides per call, from the input and the result.
	 */
	artifact?: boolean | ((input: z.output<S>, result: unknown) => boolean);
	/** Default 60 s. */
	timeoutMs?: number;
	/** Returns plain data that can be turned into JSON. Throw to report a failure. */
	handler: (input: z.output<S>, ctx: ToolContext) => Promise<unknown>;
}

export type ToolResult = { ok: true; result: unknown } | { ok: false; error: string };

export const MAX_TOOLS_PER_AGENT = 20;
export const SHELL_TOOL = "run_shell";
/** Agents that must never get the shell tool: Support reads customer email (PLAN section 7b). */
export const NO_SHELL_AGENTS = ["support"] as const;

const NAME = /^[a-z][a-z0-9_]{1,39}$/;
/** Words that mark a tool Rozi must never give an agent. Matched against the name. No payment QR either (TASK-069). */
const BANNED = /(^|_)(pay|payment|payout|transfer|raast|iban|send_email|send_mail|email_send|image|generate_image)(_|$)/;
const SHELL_LIKE = /(^|_)(shell|bash|powershell|cmd|terminal|exec|execute|spawn|eval|run_code|run_script)(_|$)/;
const SHELL_MARK = Symbol.for("rozi.shellTool");
/** The one image tool (tools/image.ts) carries this mark. Every other tool with "image" in its name is refused. */
const IMAGE_MARK = Symbol.for("rozi.imageTool");

/** Defines a tool. Checks the name and rules at once, so a bad tool fails at start-up, not in a run. */
export function defineTool<S extends z.ZodObject>(def: ToolDef<S>): ToolDef<S> {
	if (!NAME.test(def.name)) throw new Error(`Tool name "${def.name}" must be snake_case, 2-40 characters.`);
	const isImage = (def as { [IMAGE_MARK]?: true })[IMAGE_MARK] === true && def.name === "generate_image";
	if (BANNED.test(def.name) && !isImage) throw new Error(`Tool "${def.name}" is not allowed: Rozi agents get no payment, payment QR, email-send or image tool.`);
	const isShell = (def as { [SHELL_MARK]?: true })[SHELL_MARK] === true;
	if (SHELL_LIKE.test(def.name) && !isShell) throw new Error(`Tool "${def.name}" looks like a shell tool. Use run_shell from shell.ts; it follows the Shell commands setting.`);
	if (!def.description.trim()) throw new Error(`Tool "${def.name}" needs a description.`);
	if (typeof def.approval !== "function" && !["none", "owner", "deny"].includes(def.approval)) throw new Error(`Tool "${def.name}" has an unknown approval value.`);
	return def;
}

/**
 * Only tools/image.ts uses this (TASK-109, owner-approved exception to the image ban): generate_image is the one
 * image tool. The mark is set before defineTool checks the name.
 */
export function markImageTool<S extends z.ZodObject>(def: ToolDef<S>): ToolDef<S> {
	return Object.assign(def, { [IMAGE_MARK]: true });
}

/** Only shell.ts uses this, so run_shell is the one shell tool. */
export function markShellTool<S extends z.ZodObject>(def: ToolDef<S>): ToolDef<S> {
	return Object.assign(def, { [SHELL_MARK]: true });
}

/** Whether this call needs the owner's yes, and why. */
export function approvalFor(def: ToolDef, input: unknown, ctx: ToolContext): { need: ApprovalNeed; reason?: string } {
	if (typeof def.approval !== "function") return { need: def.approval };
	try {
		return def.approval(input as never, ctx);
	} catch {
		return { need: "owner", reason: "Could not decide, so Rozi asks." };
	}
}

/**
 * Runs one tool call: checks the input, asks for approval when needed, enforces the time limit, never throws.
 * `approved: true` means the runner already got the owner's yes (AI SDK approval flow).
 */
export async function runTool(def: ToolDef, raw: unknown, ctx: ToolContext, opts: { approved?: boolean } = {}): Promise<ToolResult> {
	const r = await runToolOnce(def, raw, ctx, opts);
	try {
		ctx.onToolDone?.({ tool: def.name, input: raw, ok: r.ok, error: r.ok ? undefined : r.error });
	} catch {
		// The Activity Log must never change a tool's result.
	}
	return r;
}

async function runToolOnce(def: ToolDef, raw: unknown, ctx: ToolContext, opts: { approved?: boolean }): Promise<ToolResult> {
	const parsed = def.input.safeParse(raw);
	if (!parsed.success) return { ok: false, error: `Invalid input for ${def.name}: ${z.prettifyError(parsed.error)}` };
	// Before the owner is asked: a looping call is refused, not shown for approval again.
	const loop = ctx.progress?.beforeCall(def.name, parsed.data);
	if (loop) return { ok: false, error: loop };
	if (!opts.approved) {
		const a = approvalFor(def, parsed.data, ctx);
		if (a.need === "deny") return { ok: false, error: `${def.name} is not allowed: ${a.reason ?? "refused"}` };
		if (a.need === "owner") {
			const ans: OwnerAnswer = ctx.approve ? await ctx.approve({ tool: def.name, input: parsed.data, reason: a.reason }).catch(() => false) : false;
			const yes = ans === true || (typeof ans === "object" && ans !== null && ans.approved === true);
			const said = typeof ans === "object" && ans !== null && typeof ans.reason === "string" && ans.reason.trim() ? ans.reason.trim() : undefined;
			if (!yes) return { ok: false, error: said ?? `The owner did not approve ${def.name}. Do not try it again in this run.` };
			// The owner's note goes only to this call's handler (ask_owner reads it).
			if (said) ctx = { ...ctx, ownerNote: said };
		}
	}
	if (ctx.signal.aborted) return { ok: false, error: "The run was stopped." };
	const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(def.timeoutMs ?? 60_000)]);
	try {
		const result = await Promise.race([
			def.handler(parsed.data, { ...ctx, signal }),
			new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error(ctx.signal.aborted ? "The run was stopped." : `${def.name} took too long.`)), { once: true })),
		]);
		ctx.progress?.afterCall(isArtifact(def, parsed.data, result));
		if (def.untrustedOutput) {
			const source = def.untrustedOutput.source(parsed.data);
			if (def.untrustedOutput.taints !== false) {
				ctx.taint.untrusted = true;
				if (!ctx.taint.sources.includes(source)) ctx.taint.sources.push(source);
			}
			const text = typeof result === "string" ? result : JSON.stringify(result ?? null);
			return { ok: true, result: wrapUntrusted(redact(text), source, ctx.code) };
		}
		return { ok: true, result: result ?? null };
	} catch (err) {
		return { ok: false, error: redact((err as Error)?.message ?? String(err)) };
	}
}

function isArtifact(def: ToolDef, input: unknown, result: unknown): boolean {
	if (typeof def.artifact !== "function") return def.artifact === true;
	try {
		return def.artifact(input as never, result);
	} catch {
		return false;
	}
}

/** Whether any of these tools can make an artifact (turns the no-artifact stop on). */
export const hasArtifactTools = (defs: ToolDef[]): boolean => defs.some((d) => !!d.artifact);

/** All tools Rozi knows. Agents get a subset with pick(). */
export function createToolRegistry(defs: ToolDef[]) {
	const byName = new Map<string, ToolDef>();
	for (const d of defs) {
		defineTool(d);
		if (byName.has(d.name)) throw new Error(`Tool registered twice: ${d.name}`);
		byName.set(d.name, d);
	}
	return {
		names: (): string[] => [...byName.keys()].sort(),
		get: (name: string): ToolDef | undefined => byName.get(name),
		/** The tools for one agent's job. Unknown names throw, so a typo never gives an agent nothing silently. */
		pick(names: readonly string[], agent: string): ToolDef[] {
			const unique = [...new Set(names)];
			if (unique.length > MAX_TOOLS_PER_AGENT) throw new Error(`An agent can have at most ${MAX_TOOLS_PER_AGENT} tools (asked for ${unique.length}).`);
			if (unique.includes(SHELL_TOOL) && (NO_SHELL_AGENTS as readonly string[]).includes(agent)) throw new Error(`The ${agent} agent never gets the shell tool.`);
			return unique.map((n) => {
				const d = byName.get(n);
				if (!d) throw new Error(`Unknown tool: ${n}`);
				return d;
			});
		},
	};
}

export type ToolRegistry = ReturnType<typeof createToolRegistry>;
