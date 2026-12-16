import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";

const FILE_RE = /^(\d{4})_[a-z0-9_]+\.sql$/;

/** Resolves `migrations/` from src or from the compiled dist layout, like skills.ts. */
export function resolveMigrationsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "..", "..", "migrations"),       // src/voice-room -> repo/migrations
    resolve(here, "..", "..", "..", "migrations"), // dist/src/voice-room -> repo/migrations (or release/app/migrations)
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

export interface SqlMigrationFile {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

/** Lists `NNNN_name.sql` files in version order. A missing directory means no SQL migrations. */
export function listSqlMigrations(dir = resolveMigrationsDir()): readonly SqlMigrationFile[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const files: SqlMigrationFile[] = [];
  const seen = new Set<number>();
  for (const name of names) {
    const match = FILE_RE.exec(name);
    if (!match) continue;
    const version = Number(match[1]);
    if (!Number.isSafeInteger(version) || version < 1 || seen.has(version)) {
      throw new Error("room-migration-file-invalid");
    }
    seen.add(version);
    files.push({ version, name, sql: readFileSync(resolve(dir, name), "utf8") });
  }
  files.sort((left, right) => left.version - right.version);
  return files;
}

/**
 * Applies every pending SQL migration inside the caller's transaction. The file's own
 * `PRAGMA user_version` must land exactly on its version, so a stale or partial file cannot
 * silently leave the schema one step behind the ledger.
 */
export function applySqlMigrations(db: DatabaseSync, currentVersion: number, dir = resolveMigrationsDir()): readonly number[] {
  db.exec("CREATE TABLE IF NOT EXISTS room_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, applied_at INTEGER NOT NULL);");
  const applied = new Set<number>(db.prepare("SELECT version FROM room_migrations").all().map(row => Number((row as { version: number }).version)));
  const done: number[] = [];
  for (const file of listSqlMigrations(dir)) {
    if (file.version <= currentVersion || applied.has(file.version)) continue;
    db.exec(file.sql);
    const landed = Number(db.prepare("PRAGMA user_version").get()!.user_version);
    if (landed !== file.version) throw new Error("room-migration-version-mismatch");
    db.prepare("INSERT INTO room_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(file.version, file.name, Date.now());
    done.push(file.version);
  }
  return done;
}
