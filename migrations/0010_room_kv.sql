-- Schema only: no data, no PRAGMA, no transaction. The runner wraps this file in its own transaction.
-- Namespaced key/value rows with the atomic compare-and-set the runtime needs for
-- "claim before acting, roll back on failure" state (alert cooldowns, daily locks, cursors).

CREATE TABLE room_kv (
  namespace TEXT NOT NULL CHECK(length(namespace) BETWEEN 1 AND 64),
  key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 128),
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL CHECK(updated_at >= 0),
  PRIMARY KEY(namespace, key)
) STRICT;

CREATE INDEX room_kv_namespace_updated ON room_kv(namespace, updated_at);

PRAGMA user_version = 10;
