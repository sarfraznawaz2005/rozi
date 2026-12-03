import { BrowserWindow } from "electron";
import { CredentialRequestBase, requestProblems } from "@shared/credentials";
import { credentialsChannels, credentialsEvents } from "@shared/ipc/credentials";
import type { PendingApproval } from "../agents/runner";
import { activity } from "../activity";
import { writeLog } from "../app/logger";
import { approvals } from "../approvals";
import { db } from "../db/connection";
import { repos } from "../db/repos";
import { handle } from "../ipc/register";
import { keystore } from "../security/safe-storage";
import { createCredentialStore, CredentialError, type CredentialStore } from "./store";

let store: CredentialStore | null = null;
export function credentialStore(): CredentialStore {
	store ??= createCredentialStore({ getDb: db, keystore });
	return store;
}

const pushChanged = () => {
	for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(credentialsEvents.changed);
};

/** At start: every saved secret is masked in logs from now on. */
export async function startCredentials(): Promise<void> {
	try {
		await credentialStore().registerAll();
	} catch (err) {
		writeLog("credentials", "error", "could not open saved credentials for log masking", err);
	}
}

export function registerCredentialsIpc(): void {
	handle(credentialsChannels.list, () => credentialStore().list());
	handle(credentialsChannels.remove, ({ id }) => {
		const c = credentialStore().list().find((x) => x.id === id);
		if (!credentialStore().remove(id)) throw new CredentialError("This credential is already gone.");
		activity().add({ actor: "owner", kind: "credential", outcome: "ok", summary: `Removed access to ${c?.service ?? "a service"}` });
		pushChanged();
		return { ok: true as const };
	});
	handle(credentialsChannels.submit, async ({ itemId, values }) => {
		const item = approvals()
			.state()
			.waiting.find((i) => i.id === itemId);
		if (!item?.form) throw new CredentialError("This request no longer waits.");
		// The fields come from the saved tool call, never from the page.
		const run = repos.agentRuns.get(item.ref);
		const call = ((run?.pending ?? []) as unknown as PendingApproval[]).find((p) => p.approvalId === item.form!.requestId);
		const req = CredentialRequestBase.safeParse(call?.input);
		if (!run || !call || !req.success) throw new CredentialError("This request is not valid. Press Cannot do.");
		const problems = requestProblems(req.data);
		if (problems.length) throw new CredentialError(`${problems.join(" ")} Press Cannot do.`);
		const existing = credentialStore().handleFor(call.approvalId);
		if (!existing) {
			await credentialStore().save(req.data, values, { askedBy: run.agent, runId: run.id, requestId: call.approvalId });
			activity().add({ actor: "owner", kind: "credential", runId: run.id, outcome: "ok", summary: `Gave ${run.agent} access to ${req.data.service} (sealed; the agent gets a handle)` });
			pushChanged();
		}
		await approvals().decide(itemId, "done", null);
		return { ok: true as const };
	});
}
