import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAiStore } from "../src/main/ai/store";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { createRepos } from "../src/main/db/repos";
import { createKeystore } from "../src/main/security/keystore";
import { KEY_LOST } from "../src/shared/ipc/ai";
import { tempDir } from "./helpers";

const dbs: Db[] = [];
afterEach(() => {
	for (const d of dbs.splice(0)) if (d.isOpen) d.close();
});

/** TASK-188: after a hard kill, Windows may have lost the key that opens saved API keys. */
describe("a saved API key that cannot be opened (TASK-188)", () => {
	it("marks the provider 'enter the key again' at start and on use; a new key clears it", async () => {
		const d = openFile(join(tempDir(), "rozi.db"));
		dbs.push(d);
		await runMigrations(d, MIGRATIONS);
		const repos = createRepos(() => d);
		let broken = false;
		const sealer = {
			available: async () => true,
			seal: async (p: string) => new Uint8Array(Buffer.from(p)),
			open: async (s: Uint8Array) => {
				if (broken) throw new Error("Error while decrypting the ciphertext provided to safeStorage.decryptString.");
				return Buffer.from(s).toString();
			},
		};
		const store = createAiStore({ repos, keystore: createKeystore(sealer), getDb: () => d });
		const p = await store.save({ kind: "openai", name: "My OpenAI", apiKey: "sk-test-123", baseUrl: null, defaultModel: null });
		await store.save({ kind: "ollama", name: "Local", baseUrl: "http://127.0.0.1:11434", defaultModel: null });
		expect(await store.checkKeys()).toEqual([]);
		expect(store.list().find((x) => x.id === p.id)!.testOk).toBeNull();

		broken = true;
		expect(await store.checkKeys()).toEqual(["My OpenAI"]);
		const v = store.list().find((x) => x.id === p.id)!;
		expect(v.testOk).toBe(false);
		expect(v.testError).toBe(KEY_LOST);
		await expect(store.toConfig(store.mustGet(p.id))).rejects.toThrow(/My OpenAI: Rozi could not open the saved API key.*Enter the key again/);

		broken = false;
		await store.save({ id: p.id, kind: "openai", name: "My OpenAI", apiKey: "sk-new-456", baseUrl: null, defaultModel: null });
		const again = store.list().find((x) => x.id === p.id)!;
		expect(again.testOk).toBeNull();
		expect(again.testError).toBeNull();
		expect((await store.toConfig(store.mustGet(p.id))).apiKey).toBe("sk-new-456");
	});
});
