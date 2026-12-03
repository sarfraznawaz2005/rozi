import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAiStore } from "../src/main/ai/store";
import { BACKUP_STRIP, createBackup, listBackups, newestGoodBackup, removePartialCopies } from "../src/main/db/backup";
import { openFile, type Db } from "../src/main/db/connection";
import { runMigrations } from "../src/main/db/migrate";
import { MIGRATIONS } from "../src/main/db/migrations";
import { recoverDatabase } from "../src/main/db/recover";
import { createRepos } from "../src/main/db/repos";
import { createKeystore, type Sealer } from "../src/main/security/keystore";
import { tempDir } from "./helpers";

/** TASK-164: backups hold no API keys, tokens or credential forms, and still restore. */
const MARK = "ZZSECRETMARK";
const sealer: Sealer = {
	available: async () => true,
	seal: async (plain) => new Uint8Array(Buffer.from(`SEALED:${plain}`)),
	open: async (sealed) => Buffer.from(sealed).toString("utf8").replace(/^SEALED:/, ""),
};
const dbs: Db[] = [];
afterEach(() => {
	for (const d of dbs.splice(0)) if (d.isOpen) d.close();
});

async function filled() {
	const root = tempDir();
	const file = join(root, "rozi.db");
	const d = openFile(file);
	dbs.push(d);
	await runMigrations(d, MIGRATIONS);
	const repos = createRepos(() => d);
	const keystore = createKeystore(sealer);
	const store = createAiStore({ repos, keystore, getDb: () => d });
	const p = await store.save({ kind: "anthropic", name: "Claude API", apiKey: `sk-ant-${MARK}-provider`, baseUrl: null, defaultModel: "claude-haiku-4-5-20251001" });
	const sealedB64 = async (v: string) => Buffer.from(await keystore.seal(v)).toString("base64");
	repos.settings.set("gumroad.token", await sealedB64(`${MARK}-gumroad`));
	repos.settings.set("web.search.key", await sealedB64(`${MARK}-search`));
	repos.settings.set("gmail.clientSecret", await sealedB64(`${MARK}-gmail-secret`));
	repos.settings.set("gmail.refreshToken", await sealedB64(`${MARK}-gmail-token`));
	repos.settings.set("business.name", "Kept setting");
	d.prepare("INSERT INTO credentials (id, service, why, fields, sealed, asked_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
		"cred_00000000-0000-4000-8000-000000000001",
		"test-api",
		"For the test",
		"[]",
		await keystore.seal(`${MARK}-credential`),
		"checker",
		new Date().toISOString(),
	);
	return { root, file, d, repos, store, provider: p };
}
const bytesHold = (path: string, text: string) => readFileSync(path).includes(Buffer.from(text));

describe("backups hold no secrets (TASK-164)", () => {
	it("no key, token or credential value is in the backup file's bytes, in any form; the live database keeps them", async () => {
		const { root, d, repos, store, provider } = await filled();
		const b = await createBackup(d, join(root, "backups"), "manual");
		for (const t of [MARK, "SEALED:", Buffer.from(`SEALED:sk-ant-${MARK}`).toString("base64").slice(0, 16), Buffer.from(`SEALED:${MARK}`).toString("base64").slice(0, 16)]) expect(bytesHold(b.path, t), t).toBe(false);
		// The backup name only appears after the copy is clean: no partial file is left.
		expect(readdirSync(join(root, "backups"))).toEqual([b.file]);
		// The live database is unchanged.
		expect((await store.toConfig(store.mustGet(provider.id))).apiKey).toBe(`sk-ant-${MARK}-provider`);
		expect(repos.settings.get("gumroad.token")).toBeTruthy();
		expect((d.prepare("SELECT count(*) AS n FROM credentials").get() as { n: number }).n).toBe(1);
	});

	it("a backup restores: other data is kept, and a provider asks for its key again", async () => {
		const { root, file, d, provider } = await filled();
		const dir = join(root, "backups");
		await createBackup(d, dir, "daily");
		d.close();
		writeFileSync(file, "this is not a database");
		const r = recoverDatabase(file, dir);
		expect(r.restoredFrom).toMatch(/daily\.db$/);
		expect(r.message).toMatch(/enter them again in Settings/);
		const back = openFile(file);
		dbs.push(back);
		await runMigrations(back, MIGRATIONS);
		const repos = createRepos(() => back);
		expect(repos.settings.get("business.name")).toBe("Kept setting");
		expect(repos.settings.get("gumroad.token")).toBeUndefined();
		const store = createAiStore({ repos, keystore: createKeystore(sealer), getDb: () => back });
		const p = store.mustGet(provider.id);
		expect(p.name).toBe("Claude API");
		await expect(store.toConfig(p)).rejects.toThrow(/no API key is saved\. Enter the key again in Settings/);
		// At start, the provider is marked, so routing does not pick it until the key is back.
		expect(await store.checkKeys()).toEqual(["Claude API"]);
		expect(store.mustGet(provider.id)).toMatchObject({ testOk: false });
	});

	it("a copy left by a crash is never used for a restore and is removed by the next backup", async () => {
		const { root, d } = await filled();
		const dir = join(root, "backups");
		const first = await createBackup(d, dir, "daily");
		writeFileSync(join(dir, `.partial-rozi-2099-01-01T00-00-00-000Z-daily.db.tmp`), readFileSync(join(root, "rozi.db")));
		expect(newestGoodBackup(dir)?.file).toBe(first.file);
		expect(listBackups(dir).map((x) => x.file)).toEqual([first.file]);
		await createBackup(d, dir, "manual");
		expect(readdirSync(dir).some((f) => f.startsWith(".partial-"))).toBe(false);
		// At start too (boot.ts), before any new backup.
		writeFileSync(join(dir, ".partial-x.db.tmp"), "left by a crash");
		removePartialCopies(dir);
		expect(readdirSync(dir).some((f) => f.startsWith(".partial-"))).toBe(false);
	});

	it("every place that stores a sealed value has a removal rule", () => {
		const src = join(import.meta.dirname, "..", "src/main");
		const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"));
		const sites = files.filter((f) => /\.seal\(/.test(readFileSync(join(src, f), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ""))).map((f) => f.split("\\").join("/")).sort();
		// Each file with a seal() call, and the rule that removes what it stores. A new file here needs a new rule.
		const RULES: Record<string, string> = {
			"ai/store.ts": "providers",
			"broker/store.ts": "credentials",
			"listings/index.ts": "gumroad.token",
			"mail/gmail-auth.ts": "'gmail.clientSecret', 'gmail.refreshToken'",
			"security/keystore.ts": "(the keystore itself)",
			"web/search.ts": "web.search.key",
		};
		expect(sites).toEqual(Object.keys(RULES).sort());
		const sql = BACKUP_STRIP.map((s) => s.sql).join(" ");
		for (const target of Object.values(RULES)) if (!target.startsWith("(")) expect(sql).toContain(target);
	});
});
