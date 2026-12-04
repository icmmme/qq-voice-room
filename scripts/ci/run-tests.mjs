// Auto-discovers compiled *.test.js suites under dist/tests/ and runs them concurrently on Node 24.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SKIP_DIRS = new Set(['fixtures', 'helpers']);

/**
 * Recursively discovers compiled `*.test.js` files under `distTestsDir`,
 * skipping `fixtures/` and `helpers/`, sorted lexicographically with POSIX separators.
 */
export function discoverCompiledTests(distTestsDir) {
  if (!fs.existsSync(distTestsDir)) return [];
  const results = [];

  function walk(dir, relPrefix) {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          walk(path.join(dir, entry.name), relPrefix ? `${relPrefix}/${entry.name}` : entry.name);
        }
      } else if (entry.isFile() && entry.name.endsWith('.test.js')) {
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        results.push(`dist/tests/${rel}`);
      }
    }
  }

  walk(distTestsDir, '');
  return results.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Filters discovered test paths by normalized substring or exact match.
 */
export function filterTests(files, rawFilters) {
  const filters = rawFilters
    .map(f => f.replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter(Boolean);
  if (!filters.length) return [...files];
  return files.filter(file => {
    const normalized = file.replace(/\\/g, '/');
    return filters.some(filter => normalized === filter || normalized.includes(filter));
  });
}

function parseArgs(argv) {
  let reporter = 'spec';
  const filters = [];
  for (const arg of argv) {
    if (arg.startsWith('--reporter=')) {
      reporter = arg.slice('--reporter='.length).trim() || 'spec';
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      filters.push(arg);
    }
  }
  return { reporter, filters };
}

function main() {
  const repoRoot = path.resolve(import.meta.dirname, '../..');
  const distTestsDir = path.join(repoRoot, 'dist', 'tests');
  const { reporter, filters } = parseArgs(process.argv.slice(2));

  const discovered = discoverCompiledTests(distTestsDir);
  if (!discovered.length) {
    console.error('No compiled tests found under dist/tests/. Run "npm run build" first.');
    process.exit(1);
  }

  const selected = filterTests(discovered, filters);
  if (filters.length && !selected.length) {
    console.error(`No compiled tests matched filter(s): ${filters.join(', ')}`);
    process.exit(2);
  }

  const concurrency = Math.max(2, Math.min(8, os.availableParallelism()));
  const res = spawnSync(
    process.execPath,
    ['--test', `--test-reporter=${reporter}`, `--test-concurrency=${concurrency}`, ...selected],
    { cwd: repoRoot, stdio: 'inherit' },
  );

  if (res.error) {
    console.error(res.error.message);
    process.exit(1);
  }
  process.exit(res.status ?? 1);
}

const realArgv1 = process.argv[1] && (() => {
  try { return fs.realpathSync(process.argv[1]); } catch { return path.resolve(process.argv[1]); }
})();
if (realArgv1 && realArgv1 === fs.realpathSync(import.meta.filename)) {
  main();
}
