import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { estimateTokens } from "../src/prompting/token-estimate.js";
import {
  formatMemberProfileBlock,
  formatMemoryBlock,
  formatMemorySummary,
  isValidSenderKey,
  MAX_MEMORY_SOURCES,
  parseMemoryCommand,
  ROOM_MEMORY_FILE,
  ROOM_MEMORY_SCHEMA_VERSION,
  RoomMemoryStore,
  selectPromptMemories,
  selectRelevantMemories,
  TOMBSTONE_RETENTION_MS,
} from "../src/voice-room/memory.js";

function makeTempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "qq-voice-room-memory-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("RoomMemoryStore CRUD, scoped isolation, pinning, and reload persistence", t => {
  const dir = makeTempDir(t);
  let clock = 1_700_000_000_000;
  const store = new RoomMemoryStore(dir, {
    now: () => clock,
    defaultTtlMs: 60_000,
  });

  assert.equal(store.filePath, join(dir, ROOM_MEMORY_FILE));
  assert.deepEqual(store.list(), []);

  const roomRes = store.remember({
    scope: "room",
    content: "每周六晚上群里一起打麻将",
    tags: ["活动", "麻将"],
  });
  assert.equal(roomRes.ok, true);
  if (!roomRes.ok) throw new Error("expected ok");
  assert.equal(roomRes.action, "created");
  assert.equal(roomRes.entry.scope, "room");
  assert.equal(roomRes.entry.pinned, false);
  assert.equal(roomRes.entry.expiresAt, clock + 60_000);

  clock += 1_000;
  const memberRes = store.remember({
    scope: "member",
    senderKey: "member-a1b2c3d4e5f60718",
    content: "喜欢喝乌龙茶，不要太甜",
    tags: ["饮品"],
    pinned: true,
  });
  assert.equal(memberRes.ok, true);
  if (!memberRes.ok) throw new Error("expected ok");
  assert.equal(memberRes.entry.scope, "member");
  assert.equal(memberRes.entry.senderKey, "member-a1b2c3d4e5f60718");
  assert.equal(memberRes.entry.pinned, true);
  assert.equal(memberRes.entry.expiresAt, null);

  // Verify JSON sidecar file exists and no temp files remain.
  assert.equal(existsSync(store.filePath), true);
  assert.deepEqual(readdirSync(dir), [ROOM_MEMORY_FILE]);
  const raw = JSON.parse(readFileSync(store.filePath, "utf8")) as { version: number; entries: unknown[] };
  assert.equal(raw.version, ROOM_MEMORY_SCHEMA_VERSION);
  assert.equal(raw.entries.length, 2);

  // Reload into a fresh store instance.
  const reloaded = new RoomMemoryStore(dir, { now: () => clock });
  assert.equal(reloaded.list().length, 2);
  assert.equal(reloaded.get(roomRes.entry.id)?.content, "每周六晚上群里一起打麻将");
  assert.equal(reloaded.list({ scope: "member", senderKey: "member-a1b2c3d4e5f60718" }).length, 1);
  assert.equal(reloaded.list({ scope: "member", senderKey: "member-other99999999" }).length, 0);

  // Pinning / unpinning updates expiry cleanly.
  clock += 500;
  const unpinned = reloaded.pin(memberRes.entry.id, false, clock);
  assert.ok(unpinned);
  assert.equal(unpinned.pinned, false);
  assert.notEqual(unpinned.expiresAt, null);

  const repinned = reloaded.pin(memberRes.entry.id, true, clock + 100);
  assert.ok(repinned);
  assert.equal(repinned.pinned, true);
  assert.equal(repinned.expiresAt, null);

  // Forget by ID and by keyword.
  const forgetById = reloaded.forget(roomRes.entry.id);
  assert.equal(forgetById.removed.length, 1);
  assert.equal(forgetById.remaining, 1);

  const forgetByKeyword = reloaded.forget("乌龙茶", { scope: "member" });
  assert.equal(forgetByKeyword.removed.length, 1);
  assert.equal(forgetByKeyword.remaining, 0);

  // Forgetting clears the text but keeps the row, so nothing lists or injects it any more.
  assert.equal(reloaded.list().length, 0);
  assert.equal(reloaded.list({ includeDeleted: true }).length, 2);
  assert.equal(reloaded.get(roomRes.entry.id), undefined);
  assert.equal(reloaded.forget(roomRes.entry.id).removed.length, 0, "a forgotten row cannot be forgotten twice");
  for (const tombstone of reloaded.list({ includeDeleted: true })) {
    assert.equal(tombstone.content, "");
    assert.equal(tombstone.pinned, false);
    assert.ok(tombstone.deletedAt !== null);
  }
});

test("RoomMemoryStore keeps a fact in one fixed class and renders that label", t => {
  const dir = makeTempDir(t);
  const clock = 1_700_000_000_000;
  const store = new RoomMemoryStore(dir, { now: () => clock, defaultTtlMs: null });
  const senderKey = "member-a1b2c3d4e5f60718";

  // Only the fixed classes and a `level:<domain>` are accepted; nothing else is stored.
  for (const accepted of ["learning", "goal", "preference", "status", "level:agent", "level:前端", " Level:Rust "]) {
    const stored = store.remember({ scope: "member", senderKey, content: `事实 ${accepted}`, category: accepted, now: clock });
    assert.equal(stored.ok, true, `accepted: ${accepted}`);
  }
  for (const refused of ["gossip", "level:", "level:way-too-long-domain-name", "level:agent:extra", 7 as unknown]) {
    const stored = store.remember({ scope: "member", senderKey, content: "不该被存下的事实", category: refused as string, now: clock });
    assert.equal(stored.ok, false, `refused: ${String(refused)}`);
    assert.equal(stored.ok ? undefined : stored.reason, "invalid-input");
  }

  // The label leads the injected line, so the model reads the class before the fact.
  const agent = store.remember({ scope: "member", senderKey, content: "熟练使用 agent 框架", category: "level:agent", now: clock });
  const goal = store.remember({ scope: "member", senderKey, content: "准备找 agent 方向的工作", category: "goal", now: clock });
  assert.equal(agent.ok && goal.ok, true);
  if (!agent.ok || !goal.ok) throw new Error("expected ok");
  const block = formatMemberProfileBlock([agent.entry, goal.entry]);
  assert.ok(block.includes("- 水平（agent）：熟练使用 agent 框架"));
  assert.ok(block.includes("- 目标：准备找 agent 方向的工作"));

  // An entry written before categories existed renders without a label.
  const legacy = store.remember({ scope: "member", senderKey, content: "没有类别的旧条目", now: clock });
  if (!legacy.ok) throw new Error("expected ok");
  assert.equal(legacy.entry.category, undefined);
  assert.ok(formatMemberProfileBlock([legacy.entry]).includes("- 没有类别的旧条目（"));

  // An update keeps the stored class unless it is given a new one.
  assert.equal(store.updateById(agent.entry.id, { content: "熟练使用 agent 框架与评测", now: clock }).ok, true);
  assert.equal(store.get(agent.entry.id)?.category, "level:agent");
  assert.equal(store.updateById(agent.entry.id, { content: "熟练使用 agent 框架与评测", category: "status", now: clock }).ok, true);
  assert.equal(store.get(agent.entry.id)?.category, "status");
  assert.equal(store.updateById(agent.entry.id, { content: "熟练使用 agent 框架与评测", category: "gossip", now: clock }).ok, false);
  assert.equal(store.get(agent.entry.id)?.category, "status");

  // The class is part of what a later read restores, and a broken one drops the row.
  const reloaded = new RoomMemoryStore(dir, { now: () => clock, defaultTtlMs: null });
  assert.equal(reloaded.get(agent.entry.id)?.category, "status");
  const raw = JSON.parse(readFileSync(store.filePath, "utf8")) as { entries: Array<Record<string, unknown>> };
  const broken = raw.entries.find(entry => entry.category === "level:agent")!;
  broken.category = "gossip";
  writeFileSync(store.filePath, JSON.stringify(raw), "utf8");
  const after = new RoomMemoryStore(dir, { now: () => clock, defaultTtlMs: null });
  assert.equal(after.list().some(entry => entry.id === broken.id), false, "a row whose class cannot be read is dropped");
});

test("RoomMemoryStore sources are validated, merged on update, and survive a reload", t => {
  const dir = makeTempDir(t);
  const clock = 1_700_000_000_000;
  const store = new RoomMemoryStore(dir, { now: () => clock, defaultTtlMs: null });

  for (const bad of [[0], [-1], [1.5], ["3"], [Number.MAX_SAFE_INTEGER + 2], "3" as unknown]) {
    const refused = store.remember({ scope: "member", senderKey: "member-a1b2c3d4e5f60718", content: "偏好：只用 Rust", sources: bad as number[] });
    assert.equal(refused.ok, false, `a citation that is not a row id is refused: ${JSON.stringify(bad)}`);
  }

  const created = store.remember({
    scope: "member", senderKey: "member-a1b2c3d4e5f60718", content: "偏好：只用 Rust", sources: [3, 5, 3],
  });
  assert.equal(created.ok, true);
  if (!created.ok) throw new Error("expected ok");
  assert.deepEqual(created.entry.sources, [3, 5], "a duplicate row is kept once");

  // A later distillation of other rows merges into the same entry and keeps the older rows.
  const merged = store.remember({
    scope: "member", senderKey: "member-a1b2c3d4e5f60718", content: "偏好：只用 Rust", sources: [9],
  });
  assert.equal(merged.ok && merged.action, "updated");
  assert.deepEqual(merged.ok ? merged.entry.sources : undefined, [3, 5, 9]);

  const grown = store.updateById(created.entry.id, { content: "偏好：Rust 加 Tokio", sources: [11] });
  assert.equal(grown.ok, true);
  assert.deepEqual(grown.ok ? grown.entry.sources : undefined, [3, 5, 9, 11]);

  // The cap keeps the newest rows, and a reload reads the citations back.
  const capped = store.updateById(created.entry.id, { content: "偏好：Rust 加 Tokio", sources: [12, 13, 14, 15, 16, 17] });
  assert.equal(capped.ok ? capped.entry.sources?.length : undefined, MAX_MEMORY_SOURCES);
  assert.equal(capped.ok ? capped.entry.sources?.at(-1) : undefined, 17);
  assert.equal(store.updateById(created.entry.id, { content: "偏好：Rust 加 Tokio", sources: [0] }).ok, false);

  const reloaded = new RoomMemoryStore(dir, { now: () => clock, defaultTtlMs: null });
  assert.deepEqual(reloaded.get(created.entry.id)?.sources, capped.ok ? capped.entry.sources : undefined);
});

/**
 * Forget as Joye's soft delete: the row stays with its text cleared, so the rows it came
 * from cannot be distilled into the same fact again, while nothing lists or injects it.
 */
test("RoomMemoryStore forgets softly: the row stops counting, stops injecting, and cannot come back", t => {
  const dir = makeTempDir(t);
  const clock = 1_700_000_000_000;
  const store = new RoomMemoryStore(dir, { now: () => clock, defaultTtlMs: null, maxEntries: 1 });
  const senderKey = "member-a1b2c3d4e5f60718";

  const first = store.remember({ scope: "member", senderKey, content: "偏好：只用 Rust", sources: [7] });
  assert.equal(first.ok, true);
  if (!first.ok) throw new Error("expected ok");

  const forgotten = store.forget(first.entry.id);
  assert.equal(forgotten.removed.length, 1);
  // Storage normalizes with NFKC, so the full-width colon comes back in its half-width form.
  assert.equal(forgotten.removed[0]?.content, "偏好:只用 Rust", "the caller still sees what it asked to forget");
  assert.equal(forgotten.remaining, 0);

  const tombstone = store.list({ includeDeleted: true })[0]!;
  assert.equal(tombstone.content, "");
  assert.equal(tombstone.tags, undefined);
  assert.deepEqual(tombstone.sources, [7], "the rows stay, so the fact cannot be distilled again");
  assert.equal(tombstone.deletedAt, clock);

  // Nothing lists, injects, or reaches it any more.
  assert.deepEqual(store.list(), []);
  assert.equal(store.get(first.entry.id), undefined);
  assert.equal(formatMemoryBlock(store.list()), "");
  assert.equal(formatMemberProfileBlock(store.list({ includeDeleted: true })), "");
  assert.equal(formatMemorySummary(store.list({ includeDeleted: true })), "当前暂无长期记忆。");
  assert.deepEqual(selectRelevantMemories({ entries: store.list({ includeDeleted: true }), queryText: "Rust", senderKey, now: clock }), []);
  assert.deepEqual(selectPromptMemories({ entries: store.list({ includeDeleted: true }), queryText: "Rust", senderKey, now: clock }).memberProfile, []);

  // A forgotten row cannot be edited, pinned, expired, or forgotten into something else.
  assert.equal(store.updateById(first.entry.id, { content: "偏好：改回 TypeScript" }).ok, false);
  assert.equal(store.pin(first.entry.id, true), null);
  assert.equal(store.expireById(first.entry.id), false);
  assert.equal(store.forget(first.entry.id).removed.length, 0);
  assert.equal(store.forget("Rust").removed.length, 0, "its cleared text no longer matches a keyword");
  assert.equal(store.list({ includeDeleted: true })[0]?.content, "");

  // A forgotten row is outside the pool, so a full pool still accepts a new fact.
  const second = store.remember({ scope: "member", senderKey, content: "目标：转做 Agent 方向", sources: [8] });
  assert.equal(second.ok, true, "a tombstone does not take a slot");
  assert.equal(store.remember({ scope: "member", senderKey, content: "近况：在写网关", sources: [9] }).ok, false, "the pool is full again");

  // Re-remembering the same text makes a new entry: the tombstone is not revived.
  const again = store.forget(second.ok ? second.entry.id : "");
  assert.equal(again.removed.length, 1);
  const revived = store.remember({ scope: "member", senderKey, content: "目标：转做 Agent 方向", sources: [8] });
  assert.equal(revived.ok && revived.action, "created");
  assert.equal(revived.ok ? revived.entry.deletedAt : undefined, null);

  // A tombstone outlives its own TTL and is only dropped after the retention window.
  const withTtl = new RoomMemoryStore(makeTempDir(t), { now: () => clock, defaultTtlMs: 1_000 });
  const expiring = withTtl.remember({ scope: "room", content: "群约：周六打麻将", sources: [4] });
  if (!expiring.ok) throw new Error("expected ok");
  withTtl.forget(expiring.entry.id);
  assert.equal(withTtl.list({ includeDeleted: true, now: clock + 5_000 }).length, 1, "the row outlives the TTL it had");
  assert.equal(withTtl.list({ includeDeleted: true, now: clock + TOMBSTONE_RETENTION_MS }).length, 0);
});

test("RoomMemoryStore deduplicates/upserts, refuses a full pool, and expires TTL entries", t => {
  const dir = makeTempDir(t);
  let clock = 1_000_000;
  const store = new RoomMemoryStore(dir, {
    now: () => clock,
    maxEntries: 3,
    defaultTtlMs: 10_000,
  });

  // Deduplication / upsert: same canonical content updates existing entry instead of duplicating.
  const first = store.remember({
    scope: "room",
    content: "  Project   Alpha  ",
    tags: ["project"],
  });
  assert.equal(first.ok, true);
  if (!first.ok) throw new Error("expected ok");

  clock += 100;
  const dup = store.remember({
    scope: "room",
    content: "project alpha",
    tags: ["project", "active"],
    pinned: true,
  });
  assert.equal(dup.ok, true);
  if (!dup.ok) throw new Error("expected ok");
  assert.equal(dup.action, "updated");
  assert.equal(dup.entry.id, first.entry.id);
  assert.equal(dup.entry.createdAt, 1_000_000);
  assert.equal(dup.entry.updatedAt, 1_000_100);
  assert.equal(dup.entry.pinned, true);
  assert.equal(dup.entry.expiresAt, null);
  assert.equal(store.list().length, 1);

  // Fill up to maxEntries = 3 (one entry is already there); a 4th is refused rather than
  // dropping the oldest entry, which may still be true. Updating still works at capacity.
  clock += 100;
  store.remember({ scope: "room", content: "临时梗一", pinned: false });
  clock += 100;
  const second = store.remember({ scope: "room", content: "临时梗二", pinned: false });
  assert.equal(second.ok, true, "the second entry fills the pool");
  clock += 100;
  const full = store.remember({ scope: "room", content: "临时梗三", pinned: false });
  assert.equal(full.ok, false, "a full pool refuses a new entry");
  assert.equal(full.ok ? undefined : full.reason, "capacity");

  const listed = store.list();
  assert.equal(listed.length, 3);
  assert.ok(listed.some(item => item.id === first.entry.id), "nothing is evicted at capacity");
  assert.equal(store.list().length, 3, "the pool is unchanged by a refused write");
  assert.ok(store.list().some(item => item.content === "临时梗一"), "the oldest entry survives");

  // An update is found by canonical content, so the same text with new tags updates in place.
  const stillUpdates = store.remember({ scope: "room", content: "临时梗一", tags: ["已复核"], pinned: false });
  assert.equal(stillUpdates.ok, true, "an update at capacity is unaffected");
  assert.equal(stillUpdates.ok ? stillUpdates.action : undefined, "updated");
  assert.equal(store.list().length, 3, "an update does not grow the pool");

  // TTL expiry drops non-pinned entries while keeping pinned entries across reload.
  clock += 20_000;
  assert.equal(store.pruneExpired(clock), 2);
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0]?.id, first.entry.id);

  const reloaded = new RoomMemoryStore(dir, { now: () => clock });
  assert.equal(reloaded.list().length, 1);
});

test("RoomMemoryStore rejects raw QQ IDs, invalid scopes, and corrupt sidecar files", t => {
  const dir = makeTempDir(t);
  const store = new RoomMemoryStore(dir);

  assert.equal(isValidSenderKey("member-0123456789abcdef"), true);
  assert.equal(isValidSenderKey("10001"), false);
  assert.equal(isValidSenderKey("qq12345678"), false);
  assert.equal(isValidSenderKey("qq-12345678"), false);
  assert.equal(isValidSenderKey(""), false);

  for (const badKey of ["10001", "123456789", "qq10001", "qq_999999", "  "]) {
    const res = store.remember({
      scope: "member",
      senderKey: badKey,
      content: "偏好简短回复",
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, "invalid-sender-key");
  }

  const roomWithSender = store.remember({
    scope: "room",
    senderKey: "member-0123456789abcdef",
    content: "不应接受 senderKey",
  });
  assert.equal(roomWithSender.ok, false);
  if (!roomWithSender.ok) assert.equal(roomWithSender.reason, "invalid-input");

  writeFileSync(store.filePath, "{not-valid-json", "utf8");
  assert.throws(() => new RoomMemoryStore(dir), /room-memory-corrupt/);
});

test("Privacy gating rejects secrets, PII, private paths, and hook failures fail-closed on save and inject", t => {
  const dir = makeTempDir(t);
  const blockedSamples = [
    "我的 key 是 sk-1234567890abcdef1234",
    "token: ghp_1234567890abcdefghij123456",
    "Authorization: Bearer abcdefghijklmnop",
    "联系手机号 13812345678",
    "邮箱是 alice@example.com",
    "身份证 110101199001011234",
    "目录在 D:\\demo\\secret\\notes.txt",
    "配置文件 /Users/alice/.env",
    "读取 .env.local 获取密码",
    "包含空字节\0的文本",
  ];

  const throwingStore = new RoomMemoryStore(dir, {
    permitsText: text => {
      if (text.includes("boom")) throw new Error("policy-failure");
      return !text.includes("禁止词");
    },
  });

  for (const sample of blockedSamples) {
    const res = throwingStore.remember({ scope: "room", content: sample });
    assert.equal(res.ok, false, `expected rejection for: ${sample}`);
  }

  const customBlocked = throwingStore.remember({ scope: "room", content: "这里有禁止词" });
  assert.equal(customBlocked.ok, false);
  if (!customBlocked.ok) assert.equal(customBlocked.reason, "privacy-rejected");

  const thrownBlocked = throwingStore.remember({ scope: "room", content: "trigger boom check" });
  assert.equal(thrownBlocked.ok, false);
  if (!thrownBlocked.ok) assert.equal(thrownBlocked.reason, "privacy-rejected");

  assert.equal(throwingStore.list().length, 0);

  // Even if an entry was saved before a stricter permitsText policy or edited externally on disk,
  // selectRelevantMemories and formatMemoryBlock must filter it out fail-closed.
  const saved = throwingStore.remember({ scope: "room", content: "大家喜欢讨论 TypeScript" });
  assert.equal(saved.ok, true);

  const strictPermits = (text: string) => !text.includes("TypeScript");
  const selected = throwingStore.selectRelevantMemories({
    queryText: "TypeScript",
    permitsText: strictPermits,
  });
  assert.deepEqual(selected, []);

  assert.equal(
    formatMemoryBlock(throwingStore.list(), { permitsText: strictPermits }),
    "",
  );
  assert.equal(
    formatMemoryBlock(throwingStore.list(), {
      permitsText: () => { throw new Error("fail-closed"); },
    }),
    "",
  );
});

test("selectRelevantMemories ranks by keyword + recency, isolates member scope, and enforces token budget", () => {
  const now = 2_000_000_000;
  const entries = [
    {
      id: "mem-00000001",
      scope: "room" as const,
      content: "群里周六经常一起玩乌龙茶品鉴会",
      tags: ["周六"],
      pinned: false,
      createdAt: now - 10 * 86_400_000,
      updatedAt: now - 10 * 86_400_000,
      expiresAt: null,
      deletedAt: null,
    },
    {
      id: "mem-00000002",
      scope: "room" as const,
      content: "昨天聊了 Rust 和 Node24 编译优化",
      pinned: true,
      createdAt: now - 1_000,
      updatedAt: now - 1_000,
      expiresAt: null,
      deletedAt: null,
    },
    {
      id: "mem-00000003",
      scope: "member" as const,
      senderKey: "member-alice000000001",
      content: "偏爱乌龙茶，晚上不喝咖啡",
      pinned: false,
      createdAt: now - 5_000,
      updatedAt: now - 5_000,
      expiresAt: null,
      deletedAt: null,
    },
    {
      id: "mem-00000004",
      scope: "member" as const,
      senderKey: "member-bob00000000002",
      content: "Bob 自己记录的乌龙茶私人口味",
      pinned: true,
      createdAt: now - 1_000,
      updatedAt: now - 1_000,
      expiresAt: null,
      deletedAt: null,
    },
    {
      id: "mem-00000005",
      scope: "room" as const,
      content: "已过期的乌龙茶记录",
      pinned: false,
      createdAt: now - 50_000,
      updatedAt: now - 50_000,
      expiresAt: now - 1,
      deletedAt: null,
    },
  ];

  const selected = selectRelevantMemories({
    entries,
    queryText: "今晚要不要泡乌龙茶",
    senderKey: "member-alice000000001",
    maxItems: 4,
    maxTokens: 200,
    now,
  });

  // Never leaks Bob's member memory or expired entries.
  assert.ok(!selected.some(e => e.id === "mem-00000004"));
  assert.ok(!selected.some(e => e.id === "mem-00000005"));
  // Top results should rank both tea memories ahead of unrelated Rust note, with recent member memory first.
  assert.equal(selected[0]?.id, "mem-00000003");
  assert.equal(selected[1]?.id, "mem-00000001");

  const block = formatMemoryBlock(selected);
  assert.ok(block.startsWith("【长期记忆（背景参考）】\n"));
  assert.ok(block.includes("- [成员] 偏爱乌龙茶，晚上不喝咖啡"));
  assert.ok(block.includes("- [群] 群里周六经常一起玩乌龙茶品鉴会"));
  assert.ok(estimateTokens(block) <= 200);

  // Strict maxTokens cap skips entries that exceed remaining token budget.
  const tightBudget = 60;
  const tightSelected = selectRelevantMemories({
    entries,
    queryText: "乌龙茶",
    senderKey: "member-alice000000001",
    maxItems: 5,
    maxTokens: tightBudget,
    now,
  });
  const tightBlock = formatMemoryBlock(tightSelected);
  assert.ok(tightSelected.length >= 1);
  assert.ok(estimateTokens(tightBlock) <= tightBudget);

  // Zero / non-positive budget returns empty cleanly.
  assert.deepEqual(
    selectRelevantMemories({ entries, queryText: "乌龙茶", maxItems: 3, maxTokens: 0, now }),
    [],
  );
  assert.deepEqual(
    selectRelevantMemories({ entries, queryText: "乌龙茶", maxItems: 0, maxTokens: 200, now }),
    [],
  );
});

test("parseMemoryCommand and formatMemorySummary handle owner commands and non-memory commands", t => {
  const dir = makeTempDir(t);
  const store = new RoomMemoryStore(dir);

  assert.deepEqual(parseMemoryCommand("/room remember   群吉祥物是一只橘猫  "), {
    kind: "remember",
    scope: "room",
    fact: "群吉祥物是一只橘猫",
  });
  assert.deepEqual(parseMemoryCommand("/room forget 橘猫"), {
    kind: "forget",
    query: "橘猫",
  });
  assert.deepEqual(parseMemoryCommand("/room forget mem-12ab34cd"), {
    kind: "forget",
    query: "mem-12ab34cd",
  });
  assert.deepEqual(parseMemoryCommand("/room memory"), {
    kind: "list",
  });

  // Invalid memory subcommands.
  assert.deepEqual(parseMemoryCommand("/room remember   "), {
    kind: "invalid",
    action: "remember",
    reason: "missing-fact",
  });
  assert.deepEqual(parseMemoryCommand("/room forget"), {
    kind: "invalid",
    action: "forget",
    reason: "missing-query",
  });
  assert.deepEqual(parseMemoryCommand("/room memory extra"), {
    kind: "invalid",
    action: "list",
    reason: "unexpected-args",
  });

  // Privacy-rejected remember command (both baseline and custom permitsText).
  assert.deepEqual(parseMemoryCommand("/room remember 我的手机 13900001111"), {
    kind: "rejected",
    action: "remember",
    reason: "privacy-rejected",
  });
  assert.deepEqual(
    parseMemoryCommand("/room remember 禁止写入的内容", {
      permitsText: text => !text.includes("禁止写入"),
    }),
    {
      kind: "rejected",
      action: "remember",
      reason: "privacy-rejected",
    },
  );

  // Non-memory /room commands and ordinary chat return null.
  assert.equal(parseMemoryCommand("/room status"), null);
  assert.equal(parseMemoryCommand("/room stop"), null);
  assert.equal(parseMemoryCommand("/room mode ambient"), null);
  assert.equal(parseMemoryCommand("今天天气不错"), null);

  // End-to-end summary formatting.
  assert.equal(store.summarize(), "当前暂无长期记忆。");
  const cmd = parseMemoryCommand("/room remember 群吉祥物是一只橘猫");
  assert.equal(cmd?.kind, "remember");
  if (cmd?.kind === "remember") {
    store.remember({ scope: cmd.scope, content: cmd.fact, pinned: true });
  }
  const summary = store.summarize();
  assert.ok(summary.includes("长期记忆共 1 条："));
  assert.ok(summary.includes("(群·置顶) 群吉祥物是一只橘猫"));
  assert.equal(formatMemorySummary(store.list(), { permitsText: () => false }), "当前暂无长期记忆。");
});
