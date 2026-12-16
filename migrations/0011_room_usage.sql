-- Schema only: no data, no PRAGMA, no transaction. The runner wraps this file in its own transaction.
-- Per-model token totals for one store day, so "how much did this month cost" is answerable.

CREATE TABLE room_usage (
  day TEXT NOT NULL CHECK(length(day) = 10),
  provider TEXT NOT NULL CHECK(length(provider) BETWEEN 1 AND 80),
  model TEXT NOT NULL CHECK(length(model) BETWEEN 1 AND 160),
  calls INTEGER NOT NULL DEFAULT 0 CHECK(calls >= 0),
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK(input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK(output_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK(cache_read_tokens >= 0),
  cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK(cache_write_tokens >= 0),
  reasoning_tokens INTEGER NOT NULL DEFAULT 0 CHECK(reasoning_tokens >= 0),
  PRIMARY KEY(day, provider, model)
) STRICT;

CREATE INDEX room_usage_day ON room_usage(day);

PRAGMA user_version = 11;
