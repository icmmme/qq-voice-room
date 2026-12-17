-- Schema only: no data, no PRAGMA, no transaction. The runner wraps this file in its own transaction.
-- Context compaction of the room rows that fell out of the recent-chat window.
-- `room_memory_summaries` holds the one rolling summary body; it is deleted once its oldest
-- source row leaves the history window, so a summary never outlives the bodies it was written from.
-- `room_memory_covers` holds only the watermark (ids and times, no body): it outlives the summary
-- so the same rows are never summarized twice after the text above is pruned.

CREATE TABLE room_memory_summaries (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  text TEXT NOT NULL,
  first_message_id INTEGER NOT NULL CHECK(first_message_id > 0),
  first_message_at INTEGER NOT NULL,
  last_message_id INTEGER NOT NULL CHECK(last_message_id >= first_message_id),
  last_message_at INTEGER NOT NULL,
  messages INTEGER NOT NULL CHECK(messages >= 0),
  tokens INTEGER NOT NULL CHECK(tokens >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE room_memory_covers (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  through_message_id INTEGER NOT NULL CHECK(through_message_id > 0),
  through_message_at INTEGER NOT NULL,
  messages INTEGER NOT NULL CHECK(messages >= 0),
  updated_at INTEGER NOT NULL
) STRICT;

PRAGMA user_version = 12;
