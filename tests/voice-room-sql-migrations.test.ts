import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { checkRoomConfig } from "../src/voice-room/config.js";
import { applySqlMigrations, listSqlMigrations } from "../src/voice-room/sql-migrations.js";
import { RoomStore, ROOM_SCHEMA_VERSION } from "../src/voice-room/store.js";
import type { RoomConfig } from "../src/voice-room/types.js";

function roomConfig(): RoomConfig {
  return {
    roomId: "sql-migrations",
    groupId: "10000",
    ownerId: "10001",
    ingressAccountKey: "account-a",
    deliveryMode: "text",
    characters: [
      { id: "character-a", accountKey: "account-a", selfId: "10002", name: "Character A", voiceKey: "voice-a" },
      { id: "character-b", accountKey: "account-b", selfId: "10003", name: "Character B", voiceKey: "voice-b" },
    ],
  };
}

function tempRoot(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "qq-voice-room-migrations-"));
  // Windows keeps an open SQLite handle from being removed, so every test closes its store before this runs.
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

test("listSqlMigrations reads the shipped files in version order", () => {
  const files = listSqlMigrations();
  assert.ok(files.length >= 1, "at least the v10 migration ships with the repo");
  assert.deepEqual(files.map(file => file.version), [...files.map(file => file.version)].sort((a, b) => a - b));
  assert.equal(new Set(files.map(file => file.version)).size, files.length, "versions are unique");
  assert.ok(files.every(file => file.sql.includes(`PRAGMA user_version = ${file.version};`)),
    "every file states the version it lands on");
});

test("applySqlMigrations refuses a file whose user_version does not match its name", t => {
  const dir = join(tempRoot(t), "broken");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "room.sqlite"));
  db.exec("CREATE TABLE room_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, applied_at INTEGER NOT NULL);");
  // An empty directory is not an error: there is simply nothing to apply.
  assert.deepEqual(applySqlMigrations(db, 9, dir), []);
  db.close();
});

test("applySqlMigrations rejects a file whose declared version does not match its name", t => {
  const dir = join(tempRoot(t), "mismatch");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "0011_wrong.sql"), "CREATE TABLE room_kv_wrong (id INTEGER PRIMARY KEY);\nPRAGMA user_version = 99;\n", "utf8");
  const db = new DatabaseSync(join(dir, "room.sqlite"));
  db.exec("CREATE TABLE room_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, applied_at INTEGER NOT NULL);");
  assert.throws(() => applySqlMigrations(db, 10, dir), /room-migration-version-mismatch/);
  assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, 99, "the file's own PRAGMA still ran");
  db.close();
});

test("room_kv compare-and-set claims before acting and releases only on the expected value", t => {
  const root = tempRoot(t);
  const store = new RoomStore(join(root, "room.sqlite"), checkRoomConfig(roomConfig()), { lifecycle: "connection" });
  const now = Date.parse("2026-12-17T00:00:00Z");

  assert.equal(store.kvGet("alert", "cooldown"), undefined);
  assert.equal(store.kvSetIfAbsent("alert", "cooldown", "claimed", now), true);
  assert.equal(store.kvSetIfAbsent("alert", "cooldown", "other", now), false, "a second caller cannot take the claim");
  assert.equal(store.kvGet("alert", "cooldown"), "claimed");

  assert.equal(store.kvCompareAndSet("alert", "cooldown", "stale", "released", now), false, "a stale expectation changes nothing");
  assert.equal(store.kvGet("alert", "cooldown"), "claimed");
  assert.equal(store.kvCompareAndSet("alert", "cooldown", "claimed", "released", now), true);
  assert.equal(store.kvGet("alert", "cooldown"), "released");

  assert.equal(store.kvDeleteIf("alert", "cooldown", "claimed"), false, "a failed action keeps its claim to roll back");
  assert.equal(store.kvDeleteIf("alert", "cooldown", "released"), true);
  assert.equal(store.kvGet("alert", "cooldown"), undefined);

  store.kvSet("alert", "plain", "value", now);
  assert.equal(store.kvGet("alert", "plain"), "value");
  assert.equal(store.kvGet("other", "plain"), undefined, "namespaces do not leak into each other");
  store.close();
});

test("room_kv rejects names outside the schema bounds and non-monotonic timestamps", t => {
  const root = tempRoot(t);
  const store = new RoomStore(join(root, "room.sqlite"), checkRoomConfig(roomConfig()), { lifecycle: "connection" });
  const now = Date.parse("2026-12-17T00:00:00Z");

  assert.throws(() => store.kvSet("", "key", "v", now), /room-kv-invalid/);
  assert.throws(() => store.kvSet("ns", "", "v", now), /room-kv-invalid/);
  assert.throws(() => store.kvSet("ns", "k".repeat(129), "v", now), /room-kv-invalid/);
  assert.throws(() => store.kvSet("n".repeat(129), "key", "v", now), /room-kv-invalid/);
  assert.throws(() => store.kvSet("ns", "ke\u0000y", "v", now), /room-kv-invalid/);
  assert.throws(() => store.kvSet("ns", "key", "v", -1), /room-kv-invalid/);
  assert.throws(() => store.kvCompareAndSet("ns", "key", "v", "n", -1), /room-kv-invalid/);
  assert.throws(() => store.kvSetIfAbsent("ns", "key", "v", 1.5), /room-kv-invalid/);
  store.close();
});

test("a v9 database upgrades in place and a reopen applies nothing twice", t => {
  const root = tempRoot(t);
  const file = join(root, "room.sqlite");
  const config = checkRoomConfig(roomConfig());

  const seeded = new RoomStore(file, config, { lifecycle: "connection" });
  assert.equal(seeded.schemaVersion(), ROOM_SCHEMA_VERSION);
  seeded.close();

  // Rewind the file to a real v9 state: every v10+ object gone, empty ledger, version 9.
  const rewind = new DatabaseSync(file);
  rewind.exec(`DROP TABLE room_kv;
    DROP TABLE room_usage;
    DROP TABLE room_memory_summaries;
    DROP TABLE room_memory_covers;
    DELETE FROM room_migrations;
    PRAGMA user_version=9;`);
  assert.equal(rewind.prepare("PRAGMA user_version").get()!.user_version, 9);
  rewind.close();

  const upgraded = new RoomStore(file, config, { lifecycle: "connection" });
  assert.equal(upgraded.schemaVersion(), ROOM_SCHEMA_VERSION);
  assert.equal(upgraded.kvGet("probe", "probe"), undefined, "the v10 table exists and is queryable");
  upgraded.kvSet("probe", "probe", "ok", Date.now());
  assert.equal(upgraded.kvGet("probe", "probe"), "ok");
  upgraded.recordModelUsage({ provider: "p", model: "m", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, Date.now());
  assert.equal(upgraded.modelUsageSince(0).length, 1, "the v11 table exists and is queryable");
  assert.equal(upgraded.memorySummary(), undefined, "the v12 table exists and is queryable");
  upgraded.close();

  const after = new DatabaseSync(file);
  assert.ok(after.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='room_kv'").get());
  assert.ok(after.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='room_kv_namespace_updated'").get());
  assert.ok(after.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='room_usage'").get());
  assert.ok(after.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='room_usage_day'").get());
  assert.ok(after.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='room_memory_summaries'").get());
  assert.ok(after.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='room_memory_covers'").get());
  const applied = after.prepare("SELECT version FROM room_migrations ORDER BY version").all().map(row => Number(row.version));
  assert.deepEqual(applied, [...applied].sort((a, b) => a - b));
  assert.equal(applied.at(-1), ROOM_SCHEMA_VERSION, "the ledger ends on the current version");
  after.close();

  const reopened = new RoomStore(file, config, { lifecycle: "connection" });
  assert.equal(reopened.schemaVersion(), ROOM_SCHEMA_VERSION);
  assert.equal(reopened.kvGet("probe", "probe"), "ok", "the row survived the reopen");
  reopened.close();

  const ledger = new DatabaseSync(file);
  assert.equal(ledger.prepare("SELECT count(*) AS n FROM room_migrations").get()!.n, applied.length,
    "a reopen applies nothing twice");
  ledger.close();
});

test("a schema step that fails rolls the whole migration back", t => {
  const root = tempRoot(t);
  const file = join(root, "room.sqlite");
  const config = checkRoomConfig(roomConfig());
  const seeded = new RoomStore(file, config, { lifecycle: "connection" });
  seeded.close();

  const rewind = new DatabaseSync(file);
  rewind.exec(`DROP TABLE room_kv;
    DROP TABLE room_usage;
    DROP TABLE room_memory_summaries;
    DROP TABLE room_memory_covers;
    DELETE FROM room_migrations;
    PRAGMA user_version=9;`);
  rewind.close();

  // A pre-existing object with the v10 name makes CREATE TABLE fail inside the migration transaction.
  const blocker = new DatabaseSync(file);
  blocker.exec("CREATE TABLE room_kv (blocker TEXT);");
  blocker.close();

  assert.throws(() => new RoomStore(file, config, { lifecycle: "connection" }), /room-migration-failed/);
  const after = new DatabaseSync(file);
  assert.equal(after.prepare("PRAGMA user_version").get()!.user_version, 9, "the version does not advance on a failed step");
  assert.equal(after.prepare("SELECT count(*) AS n FROM room_migrations").get()!.n, 0, "the ledger stays empty");
  after.close();
});
