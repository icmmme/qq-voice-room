import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  DEFAULT_MAX_MEMORY_CONTENT_CHARS,
  DEFAULT_MAX_WRITE_CONTENT_CHARS,
  DEFAULT_PROFILE_MAX_TOKENS,
  DEFAULT_ROOM_MEMORY_MAX_TOKENS,
  ROOM_MEMORY_FILE,
  RoomMemoryStore,
  selectPromptMemories,
} from "../src/voice-room/memory.js";

const NOW = Date.parse("2026-12-17T00:00:00Z");

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "qq-voice-room-memory-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

test("a new entry is held to the write cap, not the lenient read cap", t => {
  const store = new RoomMemoryStore(tempDir(t), { now: () => NOW });
  assert.ok(DEFAULT_MAX_WRITE_CONTENT_CHARS < DEFAULT_MAX_MEMORY_CONTENT_CHARS);

  const atCap = store.remember({ scope: "member", senderKey: "asker", content: "字".repeat(DEFAULT_MAX_WRITE_CONTENT_CHARS), now: NOW });
  assert.equal(atCap.ok, true, "exactly at the write cap is allowed");

  const overCap = store.remember({ scope: "member", senderKey: "asker", content: "字".repeat(DEFAULT_MAX_WRITE_CONTENT_CHARS + 1), now: NOW });
  assert.equal(overCap.ok, false);
  assert.equal(overCap.ok ? undefined : overCap.reason, "invalid-input");

  const overCapRoom = store.remember({ scope: "room", content: "字".repeat(DEFAULT_MAX_MEMORY_CONTENT_CHARS - 100), now: NOW });
  assert.equal(overCapRoom.ok, false, "a room fact between the two caps is refused too");

  // Updating is a write, so it cannot grow an entry past the cap either.
  if (atCap.ok) {
    const grown = store.updateById(atCap.entry.id, { content: "字".repeat(DEFAULT_MAX_WRITE_CONTENT_CHARS + 30), now: NOW });
    assert.equal(grown.ok, false);
    const shrunk = store.updateById(atCap.entry.id, { content: "缩短后的一句话", now: NOW });
    assert.equal(shrunk.ok, true);
  }
});

test("an entry longer than the write cap still loads from a file written earlier", t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, ROOM_MEMORY_FILE), JSON.stringify({
    version: 1,
    entries: [{
      id: "mem-legacy01", scope: "member", senderKey: "asker", content: "旧".repeat(DEFAULT_MAX_MEMORY_CONTENT_CHARS),
      pinned: false, createdAt: NOW, updatedAt: NOW, expiresAt: null,
    }],
  }));

  const store = new RoomMemoryStore(dir, { now: () => NOW });
  const listed = store.list({ now: NOW });
  assert.equal(listed.length, 1, "a legacy entry is not dropped on reload");
  assert.equal(listed[0]!.content.length, DEFAULT_MAX_MEMORY_CONTENT_CHARS);

  // It stays editable, which is how it shrinks back under the write cap.
  assert.equal(store.updateById("mem-legacy01", { content: "现在是一句话", now: NOW }).ok, true);
  assert.equal(store.list({ now: NOW })[0]!.content, "现在是一句话");
});

test("a candidate that no longer fits ends the fill instead of being skipped", t => {
  const dir = tempDir(t);
  const store = new RoomMemoryStore(dir, { now: () => NOW });
  const relevant = "偏好：Rust Tokio 异步运行时" + "详".repeat(100);
  assert.ok(relevant.length <= DEFAULT_MAX_WRITE_CONTENT_CHARS);
  assert.equal(store.remember({ scope: "member", senderKey: "asker", content: relevant, tags: ["Rust"], now: NOW }).ok, true);
  for (let index = 0; index < 5; index++) {
    store.remember({ scope: "member", senderKey: "asker", content: `短${index}`, now: NOW + index });
  }
  const entries = store.list({ now: NOW });

  // The ranked candidate cannot fit, so nothing is injected: a less relevant short entry
  // must not take the place of the most relevant one.
  for (const maxMemberTokens of [200, 300]) {
    const selected = selectPromptMemories({
      entries, queryText: "Rust Tokio", senderKey: "asker", now: NOW, maxMemberTokens, maxMemberItems: 10,
    });
    assert.equal(selected.memberProfile.length, 0, `budget ${maxMemberTokens} injects nothing`);
  }

  const roomy = selectPromptMemories({
    entries, queryText: "Rust Tokio", senderKey: "asker", now: NOW, maxMemberTokens: 600, maxMemberItems: 10,
  });
  assert.ok(roomy.memberProfile.length >= 1);
  // Storage normalizes with NFKC, so the full-width colon is stored as its half-width form.
  assert.equal(roomy.memberProfile[0]!.content, relevant.normalize("NFKC"), "the most relevant entry leads once it fits");
});

test("the room budget holds two entries at the write cap", t => {
  const dir = tempDir(t);
  const store = new RoomMemoryStore(dir, { now: () => NOW });
  for (const [index, char] of ["群", "约"].entries()) {
    assert.equal(store.remember({
      scope: "room", content: char.repeat(DEFAULT_MAX_WRITE_CONTENT_CHARS), pinned: true, now: NOW + index,
    }).ok, true);
  }
  const selected = selectPromptMemories({ entries: store.list({ now: NOW }), queryText: "群约", now: NOW });
  assert.equal(selected.roomContext.length, 2, `room budget ${DEFAULT_ROOM_MEMORY_MAX_TOKENS} fits two full-length facts`);
});

test("the default profile budget carries three entries at the write cap", t => {
  const dir = tempDir(t);
  const store = new RoomMemoryStore(dir, { now: () => NOW });
  for (let index = 0; index < 6; index += 1) {
    assert.equal(store.remember({
      scope: "member",
      senderKey: "asker",
      category: "preference",
      content: `条目${index}：` + "详".repeat(DEFAULT_MAX_WRITE_CONTENT_CHARS - 5),
      tags: ["Rust"],
      now: NOW + index,
    }).ok, true);
  }
  const entries = store.list({ now: NOW });
  assert.equal(entries.length, 6);

  // A turn uses the default budget, so the assertion is on the default rather than a number.
  const selected = selectPromptMemories({ entries, queryText: "Rust", senderKey: "asker", now: NOW });
  assert.equal(selected.memberProfile.length, 3,
    `default budget ${DEFAULT_PROFILE_MAX_TOKENS} holds three full-length entries`);
  // Equal scores rank newest first, and the fill stops at the first entry that no longer fits.
  assert.deepEqual(selected.memberProfile.map(entry => entry.updatedAt - NOW), [5, 4, 3]);

  const previous = selectPromptMemories({ entries, queryText: "Rust", senderKey: "asker", now: NOW, maxMemberTokens: 600 });
  assert.equal(previous.memberProfile.length, 2, "the budget this replaced stopped at two");
});

test("a write cap above the read cap is rejected", t => {
  assert.throws(() => new RoomMemoryStore(tempDir(t), {
    now: () => NOW, maxContentChars: 100, maxWriteContentChars: 200,
  }), /room-memory-max-write-content-invalid/);
  assert.throws(() => new RoomMemoryStore(tempDir(t), {
    now: () => NOW, maxWriteContentChars: 10,
  }), /room-memory-max-write-content-invalid/);
});
