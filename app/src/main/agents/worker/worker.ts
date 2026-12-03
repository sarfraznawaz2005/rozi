import type { ModelSlot } from "@shared/ipc/ai";
import type { ShellMode } from "@shared/ipc/settings";
import { subscriptionRunner } from "@edition";
import type { Price } from "../../ai/pricing";
import { createApiRunner, type StepUsageRow } from "../api-runner";
import type { AgentRunner, AgentRunResult } from "../runner";
import { createToolRegistry, toOwnerAnswer, type ToolDef } from "../tools/registry";
import { shellTool } from "../tools/shell";
import { skillFileTool } from "../tools/skill-file";
import { readDocumentTool } from "../tools/read-document";
import { writeDocumentTool } from "../tools/write-document";
import { askOwnerTool } from "../tools/ask-owner";
import { SKILL_TOOL } from "../skills";
import type { FromWorker, Port, RpcMethod, ToWorker, WorkerJob } from "./protocol";
import { deserializeError, proxyModel } from "./proxy-model";

/** The tools every worker knows. A run gets only the ones its task names (registry pick). */
import { imageTool, type MakeImage } from "../tools/image";
import { requestCredentialTool, testCredentialTool } from "../tools/credential";
import { browserTools, type BrowserCall } from "../tools/browser";
import { webTools, type WebCall } from "../tools/web";
import { policyTools } from "../tools/policy";
import { demandTools } from "../tools/demand";

export function builtInTools(o: {
	mode: () => ShellMode;
	readSkill: (skill: string, file?: string) => Promise<string>;
	customer?: boolean;
	makeImage?: MakeImage;
	/** The secret broker in main (TASK-114): a handle in, a redacted result out. */
	useCredential?: (handle: string, service: string, input: unknown) => Promise<string>;
	/** The browser manager in main (TASK-119): page actions on one site. */
	useBrowser?: BrowserCall;
	/** Read-only web tools in main (Epic 6C): page reading and the owner's search service. */
	useWeb?: WebCall;
}): ToolDef[] {
	const image = o.makeImage ? [imageTool(o.makeImage)] : [];
	const broker = o.useCredential ? [testCredentialTool(o.useCredential)] : [];
	const pages = o.useBrowser ? browserTools(o.useBrowser) : [];
	const web = o.useWeb ? [...webTools(o.useWeb), ...policyTools(o.useWeb), ...demandTools(o.useWeb)] : [];
	return [shellTool({ mode: o.mode }), skillFileTool(o.readSkill), readDocumentTool({ customer: o.customer }), writeDocumentTool(), askOwnerTool(), requestCredentialTool(), ...image, ...broker, ...pages, ...web] as ToolDef[];
}

/**
 * The agent worker's logic. entry.ts connects it to the utilityProcess parent port;
 * tests connect it to an in-memory port. One job per worker.
 */
export function serveWorker(port: Port<ToWorker, FromWorker>, opts: { extraTools?: (shellMode: () => ShellMode) => ToolDef[] } = {}): void {
	let nextId = 0;
	const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	const abort = new AbortController();
	let shellMode: ShellMode = "off";
	let started = false;

	const rpc = (method: RpcMethod, args: unknown): Promise<unknown> =>
		new Promise((resolve, reject) => {
			const id = ++nextId;
			waiting.set(id, { resolve, reject });
			port.post({ t: "rpc", id, method, args });
		});

	port.onMessage((msg) => {
		if (msg.t === "rpc-result") {
			const w = waiting.get(msg.id);
			if (!w) return;
			waiting.delete(msg.id);
			if (msg.ok) w.resolve(msg.value);
			else w.reject(deserializeError(msg.error));
		} else if (msg.t === "abort") abort.abort();
		else if (msg.t === "shellMode") shellMode = msg.mode;
		else if (msg.t === "run" && !started) {
			started = true;
			shellMode = msg.job.shellMode;
			run(msg.job)
				.then((result) => port.post({ t: "result", result }))
				.catch((err: unknown) => port.post({ t: "fatal", error: (err as Error)?.message ?? String(err) }));
		}
	});

	async function run(job: WorkerJob): Promise<AgentRunResult> {
		const mode = () => shellMode;
		const readSkill = (skill: string, file?: string) => rpc("skill", { skill, file }) as Promise<string>;
		// Main makes the image (the provider key stays in main) and refuses it when AI images are off.
		const makeImage: MakeImage = (input) => rpc("image", input) as Promise<{ base64: string }>;
		const useCredential = (handle: string, service: string, input: unknown) => rpc("credential", { handle, service, input }) as Promise<string>;
		const useBrowser: BrowserCall = (op, site, args) => rpc("browser", { op, site, args });
		const useWeb: WebCall = (op, args) => rpc("web", { op, args });
		const all = [...builtInTools({ mode, readSkill, customer: job.customer, makeImage, useCredential, useBrowser, useWeb }), ...(opts.extraTools?.(mode) ?? [])];
		const names = job.skillTool ? [...job.toolNames.filter((n) => n !== SKILL_TOOL), SKILL_TOOL] : job.toolNames.filter((n) => n !== SKILL_TOOL);
		const tools = createToolRegistry(all).pick(names, job.agent);
		const price = (kind: string, modelId: string) => rpc("price", { kind, modelId }) as Promise<Price | null>;
		// The usage row goes to main without the model object (it cannot cross the process line).
		const record = (row: Omit<StepUsageRow, "target"> & { target: { kind: string; modelId: string; providerId: string; providerName: string } }) =>
			void rpc("record", { ...row, target: { kind: row.target.kind, modelId: row.target.modelId, providerId: row.target.providerId, providerName: row.target.providerName } }).catch(() => {});

		const runner: AgentRunner =
			job.runner === "api"
				? createApiRunner({ resolve: async () => ({ ...job.target, model: proxyModel(job.target, rpc) }), price, record })
				: subscriptionRunner({ resolve: async () => job.target, price, record });

		return runner.run({
			runId: job.runId,
			agent: job.agent,
			slot: job.slot as ModelSlot,
			system: job.system,
			prompt: job.prompt,
			messages: job.messages,
			approvals: job.approvals,
			state: job.state,
			tools,
			maxSteps: job.maxSteps,
			runTokens: job.runTokens,
			maxOutputTokens: job.maxOutputTokens,
			limits: job.limits,
			signal: abort.signal,
			workdir: job.workdir,
			approve: async (call) => toOwnerAnswer(await rpc("approve", call)),
			onCheckpoint: (checkpoint) => port.post({ t: "checkpoint", checkpoint }),
			onTool: (call) => port.post({ t: "tool", call }),
		});
	}

	port.post({ t: "ready" });
}
