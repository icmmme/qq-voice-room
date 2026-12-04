import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  HARNESS_BYTE_LIMITS,
  LEGACY_LOCAL_PATH_ALLOWLIST,
  SKILL_BYTE_LIMIT,
  controlCharProblems,
  harnessSizeProblems,
  orphanTestProblems,
  privacyProblems,
  srcScrapeProblems,
} from './check-hygiene.mjs';
import { discoverCompiledTests, filterTests } from './run-tests.mjs';

test('controlCharProblems catches unexpected ASCII control chars and allows tab/CRLF/LF', () => {
  const problems = controlCharProblems({
    files: [
      { path: 'src/ok.ts', text: 'const a = "\t\r\n";\n' },
      { path: 'src/bad.ts', text: 'const re = /\x08word/;\n' },
    ],
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /src\/bad\.ts:1: unexpected control character U\+0008/);
});

test('orphanTestProblems enforces *.test.ts naming and node:test test() calls', () => {
  const problems = orphanTestProblems({
    files: [
      { path: 'tests/helpers/fake.ts', text: 'export const x = 1;\n' },
      { path: 'tests/fixtures/sample.ts', text: 'export const y = 2;\n' },
      { path: 'tests/good.test.ts', text: 'import test from "node:test";\ntest("ok", () => {});\n' },
      { path: 'tests/foo.ts', text: 'import test from "node:test";\ntest("wrong name", () => {});\n' },
      { path: 'tests/empty.test.ts', text: 'export const z = 3;\n' },
    ],
  });
  assert.equal(problems.length, 2);
  assert.match(problems[0], /tests\/foo\.ts: test file under tests\/ must end with \.test\.ts/);
  assert.match(problems[1], /tests\/empty\.test\.ts: test file under tests\/ does not call node:test test\(\)/);
});

test('srcScrapeProblems rejects readFileSync scraping src/ while allowing runtime file reads', () => {
  const problems = srcScrapeProblems({
    files: [
      {
        path: 'tests/runtime.test.ts',
        text: 'import { readFileSync } from "node:fs";\nconst raw = readFileSync(store.filePath, "utf8");\n',
      },
      {
        path: 'tests/scrape.test.ts',
        text: 'import { readFileSync } from "node:fs";\nconst code = readFileSync(join(root, "../src/foo.ts"), "utf8");\n',
      },
    ],
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /tests\/scrape\.test\.ts: scrapes src\//);
});

test('harnessSizeProblems caps AGENTS.md, CLAUDE.md, and .agents/skills/*/SKILL.md while ignoring runtime skills/', () => {
  const okAgents = 'a'.repeat(HARNESS_BYTE_LIMITS['AGENTS.md']);
  const overAgents = 'a'.repeat(HARNESS_BYTE_LIMITS['AGENTS.md'] + 1);
  const okClaude = 'c'.repeat(HARNESS_BYTE_LIMITS['CLAUDE.md']);
  const overClaude = 'c'.repeat(HARNESS_BYTE_LIMITS['CLAUDE.md'] + 1);
  const overAgentSkill = 'b'.repeat(SKILL_BYTE_LIMIT + 1);
  const bigRuntimeSkill = 'c'.repeat(SKILL_BYTE_LIMIT * 3);

  const problems = harnessSizeProblems({
    files: [
      { path: 'AGENTS.md', text: overAgents },
      { path: 'CLAUDE.md', text: overClaude },
      { path: '.agents/skills/ops/SKILL.md', text: overAgentSkill },
      { path: 'skills/deep-tech-qa/SKILL.md', text: bigRuntimeSkill },
    ],
  });
  assert.equal(problems.length, 3);
  assert.match(problems[0], /^AGENTS\.md:/);
  assert.match(problems[1], /^CLAUDE\.md:/);
  assert.match(problems[2], /^\.agents\/skills\/ops\/SKILL\.md:/);

  const okProblems = harnessSizeProblems({
    files: [
      { path: 'AGENTS.md', text: okAgents },
      { path: 'CLAUDE.md', text: okClaude },
      { path: '.agents/skills/ops/SKILL.md', text: 'b'.repeat(SKILL_BYTE_LIMIT) },
    ],
  });
  assert.deepEqual(okProblems, []);
});

test('LEGACY_LOCAL_PATH_ALLOWLIST is empty (zero legacy local-path debt)', () => {
  assert.deepEqual(LEGACY_LOCAL_PATH_ALLOWLIST, []);
});

test('privacyProblems blocks sensitive files and local paths, allows safe fixtures, and enforces stale allowlist ratchet', () => {
  const problems = privacyProblems({
    trackedFiles: [
      '.env',
      '.env.example',
      'data/room.sqlite',
      'room-memory.json',
      'tests/voice-room-memory.test.ts',
      'src/bad.ts',
    ],
    files: [
      { path: '.env.example', text: 'ROOM_API_KEY=\n' },
      { path: 'tests/voice-room-memory.test.ts', text: 'const s = "/Users/alice/.env";\n' },
      { path: 'src/bad.ts', text: 'const p1 = "/Users/mmk/.env";\nconst p2 = "D:\\demo\\secret";\n' },
    ],
    allowlist: [],
  });
  assert.equal(problems.length, 5);
  assert.match(problems[0], /^\.env: real \.env file/);
  assert.match(problems[1], /^data\/room\.sqlite: SQLite database file/);
  assert.match(problems[2], /^room-memory\.json: runtime room-memory\.json/);
  assert.match(problems[3], /^src\/bad\.ts:1: .*\/Users\/mmk\//);
  assert.match(problems[4], /^src\/bad\.ts:2: .*D:\\demo\\/);

  const stale = privacyProblems({
    trackedFiles: ['HANDOFF.md'],
    files: [{ path: 'HANDOFF.md', text: '# Clean Handoff\nNo local paths here.\n' }],
    allowlist: ['HANDOFF.md'],
    checkStaleAllowlist: true,
  });
  assert.equal(stale.length, 1);
  assert.match(stale[0], /HANDOFF\.md: listed in LEGACY_LOCAL_PATH_ALLOWLIST but no longer contains local paths/);
});

test('discoverCompiledTests and filterTests discover compiled *.test.js while skipping fixtures/helpers', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'voiceroom-run-tests-'));
  try {
    fs.mkdirSync(path.join(tmp, 'fixtures'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'helpers'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'b.test.js'), '');
    fs.writeFileSync(path.join(tmp, 'a.test.js'), '');
    fs.writeFileSync(path.join(tmp, 'nested', 'c.test.js'), '');
    fs.writeFileSync(path.join(tmp, 'helper.js'), '');
    fs.writeFileSync(path.join(tmp, 'fixtures', 'skip.test.js'), '');
    fs.writeFileSync(path.join(tmp, 'helpers', 'skip.test.js'), '');

    const found = discoverCompiledTests(tmp);
    assert.deepEqual(found, [
      'dist/tests/a.test.js',
      'dist/tests/b.test.js',
      'dist/tests/nested/c.test.js',
    ]);

    assert.deepEqual(filterTests(found, ['nested\\c']), ['dist/tests/nested/c.test.js']);
    assert.deepEqual(filterTests(found, ['./dist/tests/a.test.js']), ['dist/tests/a.test.js']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
