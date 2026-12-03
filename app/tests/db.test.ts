import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBackup, listBackups, newestGoodBackup, rotateBackups, verifyBackup } from "../src/main/db/backup";
import { DbCorruptError, openFile, type Db } from "../src/main/db/connection";
import { runMigrations, schemaVersion } from "../src/main/db/migrate";
import { MIGRATIONS, TABLES, type Migration } from "../src/main/db/migrations";
import { defineRepo } from "../src/main/db/repo";
import { recoverDatabase } from "../src/main/db/recover";
import { createRepos } from "../src/main/db/repos";
import LOCK from "../src/main/db/migrations.lock.json";
import { tempDir } from "./helpers";

const open: Db[] = [];
function fresh(file = join(tempDir(), "rozi.db")): Db {
	const d = openFile(file);
	open.push(d);
	return d;
}
afterEach(() => {
	for (const d of open.splice(0)) if (d.isOpen) d.close();
});

const tables = (d: Db) =>
	(d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((r) => r.name);

describe("migrations", () => {
	it("create every table on a fresh profile", async () => {
		const d = fresh();
		const r = await runMigrations(d, MIGRATIONS);
		expect(r.from).toBe(0);
		expect(r.to).toBe(MIGRATIONS.at(-1)!.version);
		expect(tables(d).sort()).toEqual([...TABLES].sort());
		expect((d.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);
		expect((d.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
	});

	it("do nothing when the schema is current", async () => {
		const d = fresh();
		await runMigrations(d, MIGRATIONS);
		let backups = 0;
		const r = await runMigrations(d, MIGRATIONS, async () => backups++);
		expect(r.applied).toEqual([]);
		expect(backups).toBe(0);
	});

	it("skip the backup on an empty database", async () => {
		let backups = 0;
		await runMigrations(fresh(), MIGRATIONS, async () => backups++);
		expect(backups).toBe(0);
	});

	it("write a verified backup before migrating an existing database", async () => {
		const dir = tempDir();
		const backupDir = join(dir, "backups");
		const d = fresh(join(dir, "rozi.db"));
		await runMigrations(d, MIGRATIONS);
		createRepos(() => d).settings.set("owner.country", "PK");

		const next: Migration = { version: MIGRATIONS.length + 1, name: "probe", sql: "ALTER TABLE settings ADD COLUMN probe TEXT;" };
		const events: string[] = [];
		await runMigrations(d, [...MIGRATIONS, next], async () => {
			// At backup time the new migration has not run yet.
			events.push(`backup@v${schemaVersion(d)}`);
			await createBackup(d, backupDir, "pre-migration");
		});
		events.push(`after@v${schemaVersion(d)}`);
		expect(events).toEqual([`backup@v${MIGRATIONS.length}`, `after@v${next.version}`]);

		const [b] = listBackups(backupDir);
		expect(b?.reason).toBe("pre-migration");
		expect(verifyBackup(b!.path)).toBe(true);
		// The backup holds the data as it was before the migration.
		const copy = openFile(b!.path);
		open.push(copy);
		expect(copy.prepare("SELECT value FROM settings WHERE key = 'owner.country'").get()).toEqual({ value: '"PK"' });
		expect(copy.prepare("SELECT name FROM pragma_table_info('settings') WHERE name = 'probe'").get()).toBeUndefined();
	});

	it("do not migrate when the backup fails", async () => {
		const d = fresh();
		await runMigrations(d, MIGRATIONS);
		createRepos(() => d).settings.set("x", 1);
		const next: Migration = { version: MIGRATIONS.length + 1, name: "probe", sql: "CREATE TABLE probe (id INTEGER);" };
		await expect(
			runMigrations(d, [...MIGRATIONS, next], async () => {
				throw new Error("disk full");
			}),
		).rejects.toThrow("disk full");
		expect(schemaVersion(d)).toBe(MIGRATIONS.length);
		expect(tables(d)).not.toContain("probe");
	});

	it("roll back a failing migration completely", async () => {
		const d = fresh();
		const bad: Migration = { version: 1, name: "bad", sql: "CREATE TABLE a (id INTEGER); CREATE TABLE a (id INTEGER);" };
		await expect(runMigrations(d, [bad])).rejects.toThrow();
		expect(schemaVersion(d)).toBe(0);
		expect(tables(d)).toEqual([]);
	});

	it("refuse a database from a newer app version", async () => {
		const d = fresh();
		d.exec("PRAGMA user_version = 99");
		await expect(runMigrations(d, MIGRATIONS)).rejects.toThrow(/newer than this app/);
	});
});

describe("backups", () => {
	it("keep only the newest files", async () => {
		const dir = tempDir();
		const d = fresh();
		await runMigrations(d, MIGRATIONS);
		for (let i = 0; i < 4; i++) await createBackup(d, dir, "manual");
		expect(listBackups(dir)).toHaveLength(4);
		expect(rotateBackups(dir, 2)).toHaveLength(2);
		expect(listBackups(dir)).toHaveLength(2);
		expect(existsSync(listBackups(dir)[0]!.path + "-wal")).toBe(false);
	});

	it("skip damaged files when looking for a good backup", async () => {
		const dir = tempDir();
		const d = fresh();
		await runMigrations(d, MIGRATIONS);
		const good = await createBackup(d, dir, "manual");
		writeFileSync(join(dir, "rozi-2999-01-01T00-00-00-000Z-manual.db"), "not a database");
		expect(newestGoodBackup(dir)?.file).toBe(good.file);
	});

	it("detect a damaged database file on open", () => {
		const file = join(tempDir(), "rozi.db");
		writeFileSync(file, Buffer.alloc(8192, 7));
		expect(() => openFile(file)).toThrow(DbCorruptError);
	});
});

describe("migration list", () => {
	const fingerprint = (m: Migration) =>
		createHash("sha256").update(`${m.version}\n${m.name}\n${m.sql.replace(/\r\n/g, "\n")}`).digest("hex");

	it("counts up from 1 with no gaps", () => {
		expect(MIGRATIONS.map((m) => m.version)).toEqual(MIGRATIONS.map((_, i) => i + 1));
	});

	it("is append only: a shipped migration is never edited or removed", () => {
		const now = Object.fromEntries(MIGRATIONS.map((m) => [`${m.version}_${m.name}`, fingerprint(m)]));
		for (const [key, hash] of Object.entries(LOCK as Record<string, string>)) {
			expect(now[key], `migration ${key} was removed or renamed`).toBeDefined();
			expect(now[key], `migration ${key} was edited. Add a new migration instead.`).toBe(hash);
		}
	});

	it("has every migration in the lock file", () => {
		const missing = MIGRATIONS.map((m) => `${m.version}_${m.name}`).filter((k) => !(k in LOCK));
		expect(missing, "add the new migration's fingerprint to src/main/db/migrations.lock.json").toEqual([]);
	});
});

describe("corruption recovery", () => {
	async function damagedWithBackup() {
		const dir = tempDir();
		const file = join(dir, "rozi.db");
		const backups = join(dir, "backups");
		const d = openFile(file);
		await runMigrations(d, MIGRATIONS);
		createRepos(() => d).settings.set("owner.name", "before damage");
		await createBackup(d, backups, "daily");
		d.close();
		writeFileSync(file, Buffer.alloc(8192, 7));
		return { dir, file, backups };
	}

	it("keeps the damaged file and restores the newest good backup", async () => {
		const { dir, file, backups } = await damagedWithBackup();
		expect(() => openFile(file)).toThrow(DbCorruptError);
		const r = recoverDatabase(file, backups);
		expect(r.restoredFrom).toMatch(/^rozi-.*-daily\.db$/);
		expect(readFileSync(r.keptAs).equals(Buffer.alloc(8192, 7))).toBe(true);
		const d = fresh(file);
		expect(createRepos(() => d).settings.get<string>("owner.name")).toBe("before damage");
		expect((await runMigrations(d, MIGRATIONS)).applied).toEqual([]);
		expect(readdirSync(dir).filter((f) => f.includes(".corrupt-"))).toHaveLength(1);
	});

	it("starts empty when no good backup exists, and still keeps the damaged file", async () => {
		const { file, backups } = await damagedWithBackup();
		for (const b of listBackups(backups)) writeFileSync(b.path, "broken");
		const r = recoverDatabase(file, backups);
		expect(r.restoredFrom).toBeNull();
		expect(existsSync(r.keptAs)).toBe(true);
		expect(existsSync(file)).toBe(false);
		const d = fresh(file);
		expect((await runMigrations(d, MIGRATIONS)).from).toBe(0);
	});
});

// A test-only table for the generic repo helper. Real tables arrive with their own tasks.
type Note = { id: string; title: string; status: string; tags: string[]; done: boolean; secret: Uint8Array | null; createdAt: string; updatedAt: string };
const NOTES: Migration = {
	version: MIGRATIONS.length + 1,
	name: "test_notes",
	sql: "CREATE TABLE notes (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'done')), tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags)), done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)), secret BLOB, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);",
};

describe("repos", () => {
	async function setup() {
		const d = fresh();
		await runMigrations(d, [...MIGRATIONS, NOTES]);
		const notes = defineRepo<Note, "status" | "tags" | "done">("notes", { id: "text", title: "text", status: "text", tags: "json", done: "bool", secret: "blob", createdAt: "text", updatedAt: "text" }, () => d);
		return { notes, settings: createRepos(() => d).settings };
	}

	it("create, read, update, delete with JSON and bool fields", async () => {
		const { notes } = await setup();
		const n = notes.create({ title: "CV for Ali", tags: ["cv", "urdu"] });
		expect(n.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(n.status).toBe("new");
		expect(n.done).toBe(false);
		expect(n.tags).toEqual(["cv", "urdu"]);
		const u = notes.update(n.id, { status: "done", done: true });
		expect(u?.done).toBe(true);
		expect(u!.createdAt).toBe(n.createdAt);
		expect(notes.count({ status: "done" })).toBe(1);
		expect(notes.remove(n.id)).toBe(true);
		expect(notes.get(n.id)).toBeNull();
		expect(notes.update(n.id, { title: "gone" })).toBeNull();
	});

	it("page lists and enforce table checks", async () => {
		const { notes } = await setup();
		for (const t of ["a", "b", "c"]) notes.create({ title: t });
		expect(notes.list({ limit: 2 })).toHaveLength(2);
		expect(notes.list({ limit: 2, offset: 2 })).toHaveLength(1);
		expect(() => notes.create({ title: "x", status: "weird" })).toThrow();
	});

	it("store sealed bytes as a blob", async () => {
		const { notes } = await setup();
		const n = notes.create({ title: "key", secret: new Uint8Array([1, 2, 3]) });
		expect(Array.from(notes.get(n.id)!.secret!)).toEqual([1, 2, 3]);
	});

	it("settings: set, overwrite, read all, remove", async () => {
		const { settings } = await setup();
		expect(settings.get("budget.dailyUsd")).toBeUndefined();
		settings.set("budget.dailyUsd", 1);
		settings.set("budget.dailyUsd", 2);
		settings.set("owner", { country: "PK" });
		expect(settings.get("budget.dailyUsd")).toBe(2);
		expect(settings.all()).toEqual({ "budget.dailyUsd": 2, owner: { country: "PK" } });
		expect(settings.remove("owner")).toBe(true);
	});

	it("reject unknown fields instead of building SQL from them", async () => {
		const { notes } = await setup();
		expect(() => notes.list({ where: { "title = '' OR 1=1 --": "x" } as never })).toThrow(/unknown field/);
		expect(() => notes.list({ orderBy: "id; DROP TABLE notes" as never })).toThrow(/unknown field/);
		const n = notes.create({ title: "'); DROP TABLE notes; --" });
		expect(notes.get(n.id)?.title).toBe("'); DROP TABLE notes; --");
		expect(notes.count()).toBe(1);
	});
});
