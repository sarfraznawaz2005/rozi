import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentHost } from "../src/main/agents/host";
import type { ProviderAdapter, ProviderConfig } from "../src/main/ai/providers/types";
import { createAiService } from "../src/main/ai/service";
import { createAiStore } from "../src/main/ai/store";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createOrders } from "../src/main/orders/orders";
import { createCustomerFiles, FILE_RETENTION_DAYS, filesDueAt } from "../src/main/privacy/customer-files";
import { createKeystore, type Sealer } from "../src/main/security/keystore";
import { deliverChecked, tempDir } from "./helpers";
import { inProcessWorkerWith } from "./worker-helpers";

const fakeSealer: Sealer = {
	available: async () => true,
	seal: async (plain) => new Uint8Array(Buffer.from(`sealed:${Buffer.from(plain).toString("base64")}`)),
	open: async (sealed) => Buffer.from(Buffer.from(sealed).toString("utf8").replace(/^sealed:/, ""), "base64").toString("utf8"),
};

const dbs: Db[] = [];
afterEach(() => {
	for (const d of dbs.splice(0)) if (d.isOpen) d.close();
});

const DAY = 86_400_000;

async function setup() {
	const d = openFile(join(tempDir(), "rozi.db"));
	dbs.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	let clock = new Date("2026-11-06T10:00:00Z");
	const now = () => clock;
	const root = join(tempDir(), "customers");
	mkdirSync(root, { recursive: true });
	const files = createCustomerFiles({ root, repos, now });
	const orders = createOrders({ repos, db: () => d, now, filesOf: (id) => files.statsOf(id) });
	const order = (name: string) => orders.create({ customerName: name, customerContact: "0300-1234567", service: "cv", request: "CV please", pricePkr: 1000 });
	const put = (orderId: string, name: string, text = "customer data") => writeFileSync(join(files.dirFor(orderId), name), text);
	return { d, repos, files, orders, order, put, root, tick: (days: number) => (clock = new Date(clock.getTime() + days * DAY)) };
}

describe("customer files (TASK-071)", () => {
	it("files are due 30 days after the order is delivered or cancelled, never while open or kept", () => {
		expect(FILE_RETENTION_DAYS).toBe(30);
		expect(filesDueAt({ deliveredAt: null, cancelledAt: null, keepFiles: false })).toBeNull();
		expect(filesDueAt({ deliveredAt: "2026-11-01T00:00:00.000Z", cancelledAt: null, keepFiles: false })).toBe("2026-12-01T00:00:00.000Z");
		expect(filesDueAt({ deliveredAt: null, cancelledAt: "2026-11-01T00:00:00.000Z", keepFiles: false })).toBe("2026-12-01T00:00:00.000Z");
		expect(filesDueAt({ deliveredAt: "2026-11-01T00:00:00.000Z", cancelledAt: null, keepFiles: true })).toBeNull();
	});

	it("deletion is shown first: due files are listed, and nothing is deleted until the owner clicks Delete", async () => {
		const { files, orders, order, put, tick } = await setup();
		const a = order("Ali");
		put(a.id, "cv.docx");
		put(a.id, "cnic-photo.jpg", "x".repeat(100));
		const open = order("Open order");
		put(open.id, "draft.docx");
		deliverChecked(orders, a.id);
		expect(orders.get(a.id)).toMatchObject({ files: { count: 2 }, keepFiles: false, filesDueAt: "2026-12-06T10:00:00.000Z" });

		tick(29);
		expect(files.due()).toEqual([]);
		tick(1);
		const due = files.due();
		expect(due).toEqual([expect.objectContaining({ orderId: a.id, customerName: "Ali", count: 2, bytes: 13 + 100 })]);
		// Listing is not deleting: many days later the files are still there.
		tick(60);
		expect(files.statsOf(a.id).count).toBe(2);
		// The owner clicks Delete.
		const r = files.deleteDue([a.id]);
		expect(r.deleted).toEqual([{ orderId: a.id, count: 2, bytes: 113 }]);
		expect(files.statsOf(a.id).count).toBe(0);
		expect(existsSync(join(files.root, a.id))).toBe(false);
		expect(orders.get(a.id).filesDeletedAt).not.toBeNull();
		expect(files.due()).toEqual([]);
		// The open order's files were never touched; the order and payments stay.
		expect(files.statsOf(open.id).count).toBe(1);
		expect(orders.get(a.id).customerName).toBe("Ali");
	});

	it("the per-order setting: kept files are never listed and never deleted", async () => {
		const { files, orders, order, put, tick } = await setup();
		const a = order("Ali");
		put(a.id, "cv.docx");
		orders.cancel(a.id);
		files.setKeep(a.id, true);
		expect(orders.get(a.id)).toMatchObject({ keepFiles: true, filesDueAt: null });
		tick(100);
		expect(files.due()).toEqual([]);
		// Even a direct delete call skips a kept order (for example the list was old).
		expect(files.deleteDue([a.id])).toEqual({ deleted: [], skipped: [{ orderId: a.id, reason: "You keep this order's files." }] });
		expect(files.statsOf(a.id).count).toBe(1);
		// The owner turns keep off: the order is due again.
		files.setKeep(a.id, false);
		expect(files.due().map((d) => d.orderId)).toEqual([a.id]);
	});

	it("only due orders are deleted; anything else is skipped", async () => {
		const { files, orders, order, put, tick } = await setup();
		const due = order("Due");
		const fresh = order("Fresh");
		put(due.id, "a.txt");
		put(fresh.id, "b.txt");
		deliverChecked(orders, due.id);
		tick(31);
		deliverChecked(orders, fresh.id);
		const r = files.deleteDue([due.id, fresh.id, "00000000-0000-4000-8000-000000000000"]);
		expect(r.deleted.map((d) => d.orderId)).toEqual([due.id]);
		expect(r.skipped).toEqual([
			{ orderId: fresh.id, reason: "Not due yet." },
			{ orderId: "00000000-0000-4000-8000-000000000000", reason: "Order not found." },
		]);
		expect(files.statsOf(fresh.id).count).toBe(1);
	});

	it("a folder path is only ever the order's own folder inside customers/", async () => {
		const { files, root } = await setup();
		for (const bad of ["..", "../data", "a/b", "C:\\Windows", ""]) expect(() => files.statsOf(bad)).toThrow(/Not an order/);
		expect(() => files.dirFor("00000000-0000-4000-8000-000000000000")).toThrow(/Order not found/);
		expect(readdirSync(root)).toEqual([]);
	});

	it("deleting removes a link inside the folder, not what it points to", async () => {
		const { files, orders, order, put, tick } = await setup();
		const outside = join(tempDir(), "owner-docs");
		mkdirSync(outside);
		writeFileSync(join(outside, "keep-me.txt"), "owner file");
		const a = order("Ali");
		put(a.id, "cv.docx");
		let linked = true;
		try {
			symlinkSync(outside, join(files.dirFor(a.id), "link"), "junction");
		} catch {
			linked = false; // no right to make links on this PC: the rest still runs
		}
		deliverChecked(orders, a.id);
		tick(31);
		files.deleteDue([a.id]);
		expect(existsSync(join(outside, "keep-me.txt"))).toBe(true);
		expect(existsSync(join(files.root, a.id))).toBe(false);
		// Junctions need no admin right on Windows, so the link case really ran here.
		if (process.platform === "win32") expect(linked).toBe(true);
	});
});

describe("customer text is cleaned before an AI sees it (TASK-071)", () => {
	const sample = "Customer Ali, CNIC 35202-1234567-1, phone 0300 1234567, email ali.khan@gmail.com. Needs a CV.";

	it("one-off AI calls with customer: true", async () => {
		const d = openFile(join(tempDir(), "rozi.db"));
		dbs.push(d);
		await runMigrations(d, MIGRATIONS);
		const store = createAiStore({ repos: createRepos(() => d), keystore: createKeystore(fakeSealer), getDb: () => d });
		await store.save({ kind: "ollama", name: "Local", baseUrl: "http://localhost:11434/v1", defaultModel: "llama3.2" });
		const seen: string[] = [];
		const model = new MockLanguageModelV4({
			doGenerate: async (o) => {
				seen.push(JSON.stringify(o.prompt));
				return { content: [{ type: "text", text: "ok" }], finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }, warnings: [] };
			},
		});
		const ai = createAiService({ store, prices: { price: async () => null } as never, buildAdapter: (c: ProviderConfig) => ({ config: c, createModel: () => model }) as unknown as ProviderAdapter });
		await ai.generateText({ system: "Write a CV.", prompt: sample }, { slot: "main", purpose: "local.cv", customer: true });
		expect(seen[0]).toContain("Customer Ali");
		for (const leak of ["35202", "0300", "1234567", "ali.khan@gmail.com"]) expect(seen[0]).not.toContain(leak);
		expect(seen[0]).toContain("[CNIC]");
		// Without the flag the text goes as it is (not customer data).
		await ai.generateText({ system: "s", prompt: sample }, { slot: "main", purpose: "other" });
		expect(seen[1]).toContain("35202-1234567-1");
	});

	it("agent runs with customer: true: the saved task and the model never see the numbers", async () => {
		const d = openFile(join(tempDir(), "rozi.db"));
		dbs.push(d);
		await runMigrations(d, MIGRATIONS);
		const repos = createRepos(() => d);
		const seen: string[] = [];
		const routed: string[] = [];
		const model = new MockLanguageModelV4({
			doGenerate: async (o) => {
				seen.push(JSON.stringify(o.prompt));
				return { content: [{ type: "text", text: "done" }], finishReason: { unified: "stop", raw: "end_turn" }, usage: { inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }, warnings: [] };
			},
		});
		const host = createAgentHost({
			repos,
			spawn: () => inProcessWorkerWith(),
			resolve: async (_slot, data) => (routed.push(data), { runner: "api", target: { kind: "ollama", modelId: "m", providerId: "p", providerName: "Local" }, model }),
			shellMode: () => "off",
			workRoot: tempDir(),
		});
		const id = await host.start({ agent: "writer", slot: "main", system: "Write.", prompt: `Make a CV. ${sample}`, toolNames: [], maxSteps: 2, runTokens: 20_000, customer: true, attachments: [{ source: "customer message", text: "Call me on +92 321 7654321" }] });
		await host.wait(id);
		const saved = JSON.stringify(repos.agentRuns.get(id)!.task);
		for (const text of [seen.join(""), saved]) for (const leak of ["35202", "1234567", "ali.khan@gmail.com", "7654321"]) expect(text).not.toContain(leak);
		expect(seen.join("")).toContain("Customer Ali");
		expect(routed).toEqual(["private"]);
	});
});
