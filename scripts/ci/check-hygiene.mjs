// Lightweight repository hygiene & one-way anti-rot ratchet gate.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const HARNESS_BYTE_LIMITS = Object.freeze({
  'AGENTS.md': 2560,
  'CLAUDE.md': 256,
});

export const SKILL_BYTE_LIMIT = 4096;

// One-way ratchet for legacy local machine paths (zero debt remaining).
export const LEGACY_LOCAL_PATH_ALLOWLIST = Object.freeze([]);

export const SAFE_HOME_NAMES = Object.freeze([
  'alice',
  'bob',
  'example',
  'your-user',
  'test-only',
  'runner',
  'ci',
  'ubuntu',
  'runneradmin',
]);

const AGENT_SKILL_RE = /^\.agents\/skills\/[^/]+\/SKILL\.md$/;
const TEST_FILE_RE = /^tests\/.+\.ts$/;
const TEST_CALL_RE = /(?:^|[^\w.$])test\s*\(/;
const SRC_FILE_CALL_RE = /\b(?:readFileSync|URL|join|resolve)\s*\([^;\n]*['"`](?:\.\.?\/)*src\//;
const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

const SENSITIVE_FILE_PATTERNS = [
  { re: /(?:^|\/)\.env(?:\.(?!(?:example|sample|template)$)[^/]+)?$/i, reason: 'real .env file must not be tracked' },
  { re: /\.(?:sqlite|sqlite-\w+|db|db-\w+)$/i, reason: 'SQLite database file must not be tracked' },
  { re: /(?:^|\/)room-memory\.json$/i, reason: 'runtime room-memory.json must not be tracked' },
  { re: /^(?:local|data)\//i, reason: 'local/ or data/ runtime directory must not be tracked' },
];

const LOCKFILE_RE = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/i;
const BINARY_EXT_RE = /\.(?:png|jpe?g|gif|webp|ico|bmp|pdf|zip|gz|tar|tgz|wasm|db|sqlite|sqlite3|mp3|wav|ogg|mp4|exe|dll|so|dylib)$/i;
const SELF_HYGIENE_RE = /^scripts\/ci\/check-hygiene(?:\.test)?\.mjs$/;

const UNIX_HOME_RE = /(?:\/Users|\/home)\/([A-Za-z0-9._-]+)\//g;
const WIN_USER_HOME_RE = /\b[A-Za-z]:\\Users\\([A-Za-z0-9._-]+)\\/gi;
const WIN_MACHINE_PATH_RE = /\b[A-Za-z]:\\(?:demo|proj|ProgramData)\\/gi;

function normPath(p) {
  return p.replace(/\\/g, '/');
}

function stripCommentsAndImports(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/^\s*import\s+['"][^'"]+['"]\s*;?/gm, '')
    .replace(/^\s*import\s+(?:type\s+)?(?:\*\s+as\s+\w+|\{[\s\S]*?\}|\w+(?:\s*,\s*(?:\{[\s\S]*?\}|\*\s+as\s+\w+))?)\s+from\s+['"][^'"]+['"]\s*;?/gm, '')
    .replace(/^\s*import\b.*$/gm, '')
    .replace(/\bimport\s*\(\s*['"][^'"]+['"]\s*\)/g, '');
}

/**
 * Flags unexpected ASCII control characters (excluding \t, \n, \r) in tracked text files.
 */
export function controlCharProblems({ files }) {
  const problems = [];
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || typeof file.text !== 'string') continue;
    const p = normPath(file.path);
    if (BINARY_EXT_RE.test(p)) continue;
    const lines = file.text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = CONTROL_CHAR_RE.exec(lines[i]);
      if (m) {
        problems.push(`${p}:${i + 1}: unexpected control character U+${m[0].charCodeAt(0).toString(16).padStart(4, '0')}`);
      }
    }
  }
  return problems;
}

/**
 * Ensures every non-helper/fixture `.ts` file under `tests/` is named `*.test.ts` and calls `test(...)`.
 */
export function orphanTestProblems({ files }) {
  const problems = [];
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || typeof file.text !== 'string') continue;
    const p = normPath(file.path);
    if (!TEST_FILE_RE.test(p) || p.endsWith('.d.ts')) continue;
    if (p.startsWith('tests/fixtures/') || p.startsWith('tests/helpers/')) continue;
    if (!p.endsWith('.test.ts')) {
      problems.push(`${p}: test file under tests/ must end with .test.ts (or move shared helpers to tests/helpers/ or tests/fixtures/)`);
      continue;
    }
    if (!TEST_CALL_RE.test(file.text)) {
      problems.push(`${p}: test file under tests/ does not call node:test test(); wrap assertions in test()`);
    }
  }
  return problems;
}

/**
 * Rejects tests under `tests/` that scrape `src/` source text directly via `readFileSync`.
 */
export function srcScrapeProblems({ files }) {
  const problems = [];
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || typeof file.text !== 'string') continue;
    const p = normPath(file.path);
    if (!TEST_FILE_RE.test(p) || p.endsWith('.d.ts')) continue;
    const stripped = stripCommentsAndImports(file.text);
    if (/\breadFileSync\b/.test(stripped) && SRC_FILE_CALL_RE.test(stripped)) {
      problems.push(`${p}: scrapes src/ source text with readFileSync; test compiled behavior instead`);
    }
  }
  return problems;
}

/**
 * Enforces UTF-8 byte limits on `AGENTS.md` and `.agents/skills/<name>/SKILL.md` (ignores runtime `skills/`).
 */
export function harnessSizeProblems({ files }) {
  const problems = [];
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || typeof file.text !== 'string') continue;
    const p = normPath(file.path);
    let limit;
    if (Object.prototype.hasOwnProperty.call(HARNESS_BYTE_LIMITS, p)) {
      limit = HARNESS_BYTE_LIMITS[p];
    } else if (AGENT_SKILL_RE.test(p)) {
      limit = SKILL_BYTE_LIMIT;
    } else {
      continue;
    }
    const bytes = Buffer.byteLength(file.text, 'utf8');
    if (bytes > limit) {
      problems.push(`${p}: ${bytes} bytes exceeds harness limit of ${limit} bytes`);
    }
  }
  return problems;
}

function findLocalPathHits(text, safeHomes) {
  const hits = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;

    UNIX_HOME_RE.lastIndex = 0;
    for (const m of line.matchAll(UNIX_HOME_RE)) {
      if (!safeHomes.has(m[1].toLowerCase())) {
        hits.push({ lineNo, match: m[0] });
      }
    }

    WIN_USER_HOME_RE.lastIndex = 0;
    for (const m of line.matchAll(WIN_USER_HOME_RE)) {
      if (!safeHomes.has(m[1].toLowerCase())) {
        hits.push({ lineNo, match: m[0] });
      }
    }

    WIN_MACHINE_PATH_RE.lastIndex = 0;
    for (const m of line.matchAll(WIN_MACHINE_PATH_RE)) {
      hits.push({ lineNo, match: m[0] });
    }
  }
  return hits;
}

/**
 * Checks for tracked sensitive files/directories and personal/local machine paths,
 * enforcing a one-way ratchet on `allowlist` when `checkStaleAllowlist` is true.
 */
export function privacyProblems({
  trackedFiles,
  files = [],
  allowlist = LEGACY_LOCAL_PATH_ALLOWLIST,
  checkStaleAllowlist = false,
}) {
  const problems = [];
  const tracked = (trackedFiles ?? files.map(f => f.path)).map(normPath);
  const allowSet = new Set(allowlist.map(normPath));
  const safeHomes = new Set(SAFE_HOME_NAMES.map(n => n.toLowerCase()));

  for (const p of tracked) {
    for (const rule of SENSITIVE_FILE_PATTERNS) {
      if (rule.re.test(p)) {
        problems.push(`${p}: ${rule.reason}`);
        break;
      }
    }
  }

  const fileMap = new Map();
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || typeof file.text !== 'string') continue;
    const p = normPath(file.path);
    fileMap.set(p, file.text);
    if (LOCKFILE_RE.test(p) || BINARY_EXT_RE.test(p) || SELF_HYGIENE_RE.test(p)) continue;

    const hits = findLocalPathHits(file.text, safeHomes);
    if (allowSet.has(p)) continue;
    for (const hit of hits) {
      problems.push(`${p}:${hit.lineNo}: personal or local machine path "${hit.match}" must not be committed`);
    }
  }

  if (checkStaleAllowlist) {
    for (const allowedPath of allowSet) {
      const text = fileMap.get(allowedPath);
      if (text === undefined || findLocalPathHits(text, safeHomes).length === 0) {
        problems.push(`${allowedPath}: listed in LEGACY_LOCAL_PATH_ALLOWLIST but no longer contains local paths; remove it from the allowlist`);
      }
    }
  }

  return problems;
}

function main() {
  const repoRoot = path.resolve(import.meta.dirname, '../..');
  const trackedFiles = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);

  const existingTracked = trackedFiles.filter(rel => {
    const abs = path.join(repoRoot, rel);
    return fs.existsSync(abs) && fs.statSync(abs).isFile();
  });

  const textFiles = [];
  for (const rel of existingTracked) {
    if (LOCKFILE_RE.test(rel) || BINARY_EXT_RE.test(rel)) continue;
    const buf = fs.readFileSync(path.join(repoRoot, rel));
    if (buf.includes(0)) continue;
    textFiles.push({ path: rel, text: buf.toString('utf8') });
  }

  const problems = [
    ...controlCharProblems({ files: textFiles }),
    ...orphanTestProblems({ files: textFiles }),
    ...srcScrapeProblems({ files: textFiles }),
    ...harnessSizeProblems({ files: textFiles }),
    ...privacyProblems({ trackedFiles: existingTracked, files: textFiles, checkStaleAllowlist: true }),
  ];

  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  console.log(`hygiene ok (${existingTracked.length} tracked files checked)`);
}

const realArgv1 = process.argv[1] && (() => {
  try { return fs.realpathSync(process.argv[1]); } catch { return path.resolve(process.argv[1]); }
})();
if (realArgv1 && realArgv1 === fs.realpathSync(import.meta.filename)) {
  main();
}
