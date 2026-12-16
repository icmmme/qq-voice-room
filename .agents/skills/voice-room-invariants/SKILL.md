---
name: voice-room-invariants
description: >-
  Cross-module negative invariants, delivery ledger semantics, privacy boundaries, schema rules,
  and test hygiene for qq-voice-room. Read before modifying runtime, store, memory, or tests.
---

# Voice Room Invariants

## Delivery Ledger & Audio Fence

- **At-most-once delivery**: distinguish certain non-delivery from `uncertain` outcomes. Never retry a send whose outcome is unknown (`TIMEOUT`, closed socket, or post-start transport error).
- **Audio fence isolation**: restart-leftover unknown audio attempts must block conflicting audio replays while never blocking subsequent text delivery through the FIFO queue.
- **Platform ACK != real playback**: OneBot message ACKs confirm platform receipt only; never treat synthetic tests or platform ACKs as proof of real QQ client audio playback.
- **Delivery presentation**: Strategy A forward cards (`>280` chars or `>=3` segments) send zero TTS; concise replies (`<=280` chars and `<=2` segments) stay chat bubbles + optional voice.

## Context, Memory & Vision Privacy

- **Overnight cutoff**: preserve the 45-minute history gap cutoff and single-parent `quotedMessage` injection so stale overnight chat never pollutes a fresh session.
- **Scoped long-term memory**: `room-memory.json` stays isolated from `room.sqlite` with atomic writes, fail-closed `PrivacyGuard`, and strict rejection of raw QQ IDs, secrets, and local paths.
- **Memory-only images**: never persist image URLs or bytes into `room.sqlite`; keep SSRF-hardened bounded fetching and clear `RecentImageCache` on `close()`.

## SQLite Schema & Two Skill Directories

- **Schema v11 compatibility**: keep `room.sqlite` schema v11 backwards-compatible. Back up before any migration, and never drop/rename tables or columns without explicit Owner authorization. Schema steps from v10 on live in `migrations/NNNN_*.sql` and must state the `PRAGMA user_version` they land on.
- **Skill directory split**: `.agents/skills/*/SKILL.md` holds engineering rules for Coding Agents; `skills/*/SKILL.md` holds hot-reloaded runtime group-chat skills for the bot. Never mix them.

## Test & Hygiene Discipline

- New tests belong under `tests/*.test.ts` using `node:test` (shared helpers under `tests/helpers/` or `tests/fixtures/`).
- Never scrape `src/` source text via `readFileSync` in tests; test compiled runtime behavior instead.
- Mark any transitional compatibility test with `// @temporary: <retirement condition>`.
- Respect harness byte caps enforced by `scripts/ci/check-hygiene.mjs` (`AGENTS.md <= 2560B`, `CLAUDE.md <= 256B`, `.agents/skills/*/SKILL.md <= 4096B`).
