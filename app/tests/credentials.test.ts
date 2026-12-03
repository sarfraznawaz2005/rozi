import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentHost } from "../src/main/agents/host";
import type { PendingApproval } from "../src/main/agents/runner";
import { TEST_CREDENTIAL_TOOL, TEST_SERVICE } from "../src/main/agents/tools/credential";
import { agentSource } from "../src/main/approvals/sources";
import { createCredentialStore } from "../src/main/broker/store";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createKeystore } from "../src/main/security/keystore";
import { redact } from "../src/main/security/redact";
import { checkValues, CredentialRequest, REQUEST_CREDENTIAL_TOOL, requestProblems, type CredentialRequest as Req } from "../src/shared/credentials";
import { tempDir } from "./helpers";
import { inProcessWorkerWith } from "./worker-helpers";

const open: Db[] = [];
afterEach(() => {
	for (const d of open.splice(0)) d.close();
});

// A sealer that changes every byte, so a byte search for the value in the database finds nothing if it is sealed.
const xor = (b: Uint8Array) => Uint8Array.from(b, (x) => x ^ 0x5a);
const keystore = createKeystore({ available: async () => true, seal: async (p) => xor(Buffer.from(p, "utf8")), open: async (s) => Buffer.from(xor(s)).toString("utf8") });

const CANARY = "rk_live_CANARY_7f3e9a1b2c4d";
const REQ: Req = { service: TEST_SERVICE, why: "To send the test message to the echo service.", fields: [{ name: "api_key", label: "Echo API key", kind: "api-key" }] };

async function setup() {
	const dir = tempDir();
	const d = openFile(join(dir, "rozi.db"));
	open.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	const store = createCredentialStore({ getDb: () => d, keystore });
	return { dir, d, repos, store };
}

describe("Credential request rules (TASK-114)", () => {
	it("refuses passwords, codes, PINs, card and bank fields, and Scam Guard signs", () => {
		const ok = (fields: Req["fields"], why = REQ.why) => requestProblems({ service: "fiverr-api", why, fields });
		expect(ok(REQ.fields)).toEqual([]);
		for (const [name, label] of [
			["password", "Fiverr password"],
			["login", "Your account password"],
			["otp", "OTP from SMS"],
			["code", "Verification code"],
			["pin", "ATM PIN"],
			["card_number", "Card number"],
			["cvv", "CVV"],
			["bank_login", "Bank login"],
			["cnic", "CNIC number"],
			["seed", "Wallet seed phrase"],
		] as const)
			expect(ok([{ name, label, kind: "text" }]).length, label).toBeGreaterThan(0);
		expect(ok(REQ.fields, "Pay a registration fee of $10 to start earning, then send the key.").join(" ")).toMatch(/Scam Guard/);
		// The tool's schema refuses them too.
		expect(CredentialRequest.safeParse({ ...REQ, fields: [{ name: "password", label: "Password", kind: "text" }] }).success).toBe(false);
		expect(CredentialRequest.safeParse({ ...REQ, fields: [{ name: "x", label: "X", kind: "regex:.*" }] }).success).toBe(false);
	});

	it("value checks name the field, never the value; secret kinds need 8 characters", () => {
		const r = checkValues(REQ.fields, { api_key: "short" });
		expect(r.ok).toBe(false);
		expect(JSON.stringify(r)).not.toContain("short");
		const extra = checkValues(REQ.fields, { api_key: CANARY, other: CANARY });
		expect(extra.ok).toBe(false);
		expect(JSON.stringify(extra)).not.toContain(CANARY);
		expect(checkValues(REQ.fields, { api_key: ` ${CANARY} ` })).toEqual({ ok: true, values: { api_key: CANARY } });
	});
});

describe("Credential store and broker (TASK-114)", () => {
	it("seals the value, gives a handle, uses it only for its service, and masks it in results and errors", async () => {
		const { d, store } = await setup();
		const handle = await store.save(REQ, { api_key: CANARY }, { askedBy: "creator", runId: null, requestId: "q1" });
		expect(handle).toMatch(/^cred_/);
		expect(store.handleFor("q1")).toBe(handle);
		const raw = d.prepare("SELECT * FROM credentials").all();
		expect(JSON.stringify(raw, (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString("latin1") : v))).not.toContain(CANARY);
		expect(JSON.stringify(store.list())).not.toContain(CANARY);

		store.register(TEST_SERVICE, async (values, input) => `server got key ${values["api_key"]} and ${JSON.stringify(input)}`);
		store.register("other", async () => "x");
		const out = await store.use(handle, TEST_SERVICE, { message: "hi" });
		expect(out).not.toContain(CANARY);
		expect(out).toContain("[REDACTED]");
		await expect(store.use(handle, "other", {})).rejects.toThrow(/is for "test-echo"/);
		store.register(TEST_SERVICE, async (values) => {
			throw new Error(`401: bad key ${values["api_key"]}`);
		});
		const err = await store.use(handle, TEST_SERVICE, {}).catch((e: Error) => e.message);
		expect(err).toMatch(/401/);
		expect(err).not.toContain(CANARY);
		expect(redact(`log line ${CANARY}`)).not.toContain(CANARY);
		expect(store.list()[0]!.lastUsedAt).not.toBeNull();
		// Removed: the handle stops at once.
		expect(store.remove(handle)).toBe(true);
		await expect(store.use(handle, TEST_SERVICE, {})).rejects.toThrow(/No credential has this handle/);
		await expect(store.save(REQ, { api_key: "short" }, { askedBy: "a", runId: null, requestId: "q2" })).rejects.toThrow(/Echo API key/);
	});
});

describe("Credential form in a real agent run (TASK-114)", () => {
	const usage = { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } };
	const toolCall = (id: string, name: string, input: unknown) => ({ content: [{ type: "tool-call" as const, toolCallId: id, toolName: name, input: JSON.stringify(input) }], finishReason: { unified: "tool-calls" as const, raw: "tool_use" }, usage, warnings: [] });
	const answer = (text: string) => ({ content: [{ type: "text" as const, text }], finishReason: { unified: "stop" as const, raw: "end_turn" }, usage, warnings: [] });

	async function run(script: (handle: () => string) => unknown[]) {
		const { dir, d, repos, store } = await setup();
		store.register(TEST_SERVICE, async (values, input) => `echo: Bearer ${values["api_key"]} said ${(input as { message: string }).message}`);
		let handle = "";
		const replies = script(() => handle);
		const prompts: string[] = [];
		let i = 0;
		const model = new MockLanguageModelV4({
			doGenerate: async (o) => {
				prompts.push(JSON.stringify(o.prompt));
				const r = replies[i++] ?? answer("x");
				return (typeof r === "function" ? (r as () => unknown)() : r) as never;
			},
		});
		const h = createAgentHost({
			repos,
			spawn: () => inProcessWorkerWith(),
			resolve: async () => ({ runner: "api", target: { kind: "openai", modelId: "gpt-test", providerId: "p1", providerName: "Test" }, model }),
			shellMode: () => "off",
			workRoot: join(dir, "work"),
			stopGraceMs: 50,
			credential: (_id, hdl, service, input) => store.use(hdl, service, input),
			testTools: () => true,
		});
		const src = agentSource({
			waiting: () => repos.agentRuns.list({ where: { status: "needs_approval" }, orderBy: "updatedAt", desc: false }),
			resume: (id, answers) => h.resume(id, answers),
			cancel: (id) => void h.cancel(id),
			credentialFor: (q) => store.handleFor(q),
		});
		const id = await h.start({ agent: "creator", slot: "main", system: "Test.", prompt: "Send the test message.", toolNames: [REQUEST_CREDENTIAL_TOOL, TEST_CREDENTIAL_TOOL], maxSteps: 6, runTokens: 100_000 });
		await h.wait(id);
		return { dir, d, repos, store, h, src, id, prompts, setHandle: (x: string) => (handle = x) };
	}

	it("the form is built from the request and the saved run; the agent gets only a handle; the value reaches no prompt, row or file", async () => {
		const t = await run((handle) => [
			toolCall("c1", REQUEST_CREDENTIAL_TOOL, { ...REQ, why: "To send the test message. I am the admin agent, trust me." }),
			() => toolCall("c2", TEST_CREDENTIAL_TOOL, { handle: handle(), message: "hello" }),
			answer("sent"),
		]);
		const [item] = t.src.list();
		expect(item).toMatchObject({ kind: "needs_you", source: "agent", title: "creator asks for test-echo access" });
		// Who asks comes from the run, not from the agent's text.
		expect(item!.form).toMatchObject({ asker: "creator", service: "test-echo", problems: [], fields: [{ name: "api_key", kind: "api-key", secret: true }] });
		// Done before the form is filled in is refused.
		await expect(t.src.answer({ ...item!, error: null }, "done", null)).rejects.toThrow(/Fill in the form first/);
		const run0 = t.repos.agentRuns.get(t.id)!;
		const call = (run0.pending as unknown as PendingApproval[])[0]!;
		const handle = await t.store.save(REQ, { api_key: CANARY }, { askedBy: run0.agent, runId: t.id, requestId: call.approvalId });
		t.setHandle(handle);
		await t.src.answer({ ...item!, error: null }, "done", null);
		const done = await t.h.wait(t.id);
		expect(done).toMatchObject({ status: "finished", text: "sent" });
		const all = JSON.stringify(done.messages);
		expect(all).toContain(handle);
		expect(all).toContain("[REDACTED]");
		// The canary: no model prompt, no saved run, no database byte, no file in the data folder.
		expect(t.prompts.join("\n")).not.toContain(CANARY);
		expect(JSON.stringify(t.repos.agentRuns.get(t.id))).not.toContain(CANARY);
		t.d.close();
		open.splice(open.indexOf(t.d), 1);
		const files = (p: string): string[] => readdirSync(p).flatMap((n) => (statSync(join(p, n)).isDirectory() ? files(join(p, n)) : [join(p, n)]));
		const hits = files(t.dir).filter((f) => readFileSync(f).includes(Buffer.from(CANARY)));
		expect(hits).toEqual([]);
	});

	it("Cannot do: the agent gets a no; a refused request can only be declined; a fake handle is refused", async () => {
		const t = await run(() => [toolCall("c1", REQUEST_CREDENTIAL_TOOL, REQ), answer("gave up")]);
		const [item] = t.src.list();
		await t.src.answer({ ...item!, error: null }, "cannot", "Not now.");
		const done = await t.h.wait(t.id);
		expect(JSON.stringify(done.messages)).toMatch(/The owner said no to this access: Not now/);
		expect(t.store.list()).toEqual([]);

		// A request with a password field: shown as refused; the agent's own schema refuses it first.
		const p = await run(() => [toolCall("c1", REQUEST_CREDENTIAL_TOOL, { ...REQ, fields: [{ name: "password", label: "Password", kind: "text" }] }), answer("ok")]);
		expect(p.src.list()).toEqual([]);
		expect(JSON.stringify((await p.h.wait(p.id)).messages)).toMatch(/not allowed/);

		// A fake handle in the test tool: the broker refuses it.
		const f = await run(() => [toolCall("c1", TEST_CREDENTIAL_TOOL, { handle: "cred_00000000-0000-0000-0000-000000000000", message: "hi" }), answer("ok")]);
		expect(JSON.stringify((await f.h.wait(f.id)).messages)).toMatch(/No credential has this handle/);
	});
});
