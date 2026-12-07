import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_DIGEST_DOMAINS } from "../src/voice-room/digest-config.js";
import { parseDailyDigestPayload } from "../src/voice-room/digest-generator.js";
import { renderDailyDigestCards } from "../src/voice-room/digest-render.js";
import { zonedDateParts } from "../src/voice-room/digest-scheduler.js";
import {
  extractCoveredTermsFromEntries,
  pickNextDomainsFromEntries,
  type DigestHistoryEntry,
} from "../src/voice-room/digest-store.js";

const DEFAULT_SSH_HOST = "root@106.14.53.119";
const PNG_MAGIC_HEX = "89504e470d0a1a0a";

function parseFlags(argv: readonly string[]): { readonly flags: Map<string, string | boolean>; readonly positionals: string[] } {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(key, next);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }
  return { flags, positionals };
}

function stringFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const val = flags.get(name);
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

function parseDomainsArg(raw: string | undefined): readonly string[] {
  if (!raw) return DEFAULT_DIGEST_DOMAINS;
  const list: string[] = [];
  const seen = new Set<string>();
  for (const item of raw.split(/[,，、\r\n]+/)) {
    const clean = item.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      list.push(clean);
    }
  }
  if (list.length < 2) throw new Error("digest-agy: --domains requires at least 2 distinct domains");
  return list;
}

function runRemoteBash(sshHost: string, script: string): string {
  const lf = script.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return execFileSync(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", sshHost, "bash -s"],
    { input: lf, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
  );
}

function cmdState(flags: Map<string, string | boolean>): void {
  const sshHost = stringFlag(flags, "ssh") ?? DEFAULT_SSH_HOST;
  const timeZone = stringFlag(flags, "timezone") ?? "Asia/Shanghai";
  const domains = parseDomainsArg(stringFlag(flags, "domains"));

  const remoteScript = `
set -euo pipefail
node - <<'EOF'
const fs = require('node:fs');
const path = require('node:path');
const cfgPath = '/etc/voiceroom/room.lifecycle.json';
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const dataDir = path.resolve(path.dirname(cfgPath), cfg.dataDir);
const histPath = path.join(dataDir, 'digest-history.json');
let history = { version: 1, entries: [] };
if (fs.existsSync(histPath)) {
  try { history = JSON.parse(fs.readFileSync(histPath, 'utf8')); } catch {}
}
console.log(JSON.stringify({ dataDir, entries: Array.isArray(history.entries) ? history.entries : [] }));
EOF
`;
  const stdout = runRemoteBash(sshHost, remoteScript).trim();
  const remote = JSON.parse(stdout) as { dataDir: string; entries: DigestHistoryEntry[] };
  const parts = zonedDateParts(Date.now(), timeZone);
  const todayEntry = remote.entries.find(e => e.date === parts.date);
  const targetDomains = pickNextDomainsFromEntries(remote.entries, domains);
  const coveredTerms = extractCoveredTermsFromEntries(remote.entries);

  console.log(JSON.stringify({
    date: parts.date,
    timeZone,
    alreadySentToday: todayEntry?.status === "sent",
    todayStatus: todayEntry?.status ?? "none",
    targetDomains,
    coveredTerms,
    historyCount: remote.entries.length,
  }, null, 2));
}

function loadAndValidatePayload(inputPath: string) {
  const abs = resolve(inputPath);
  const raw = readFileSync(abs, "utf8");
  const parsed = JSON.parse(raw) as {
    date?: unknown;
    terms?: Array<{ domain?: unknown }>;
  };
  const date = typeof parsed?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date)
    ? parsed.date
    : zonedDateParts(Date.now(), "Asia/Shanghai").date;
  if (!Array.isArray(parsed?.terms) || parsed.terms.length !== 2
    || typeof parsed.terms[0]?.domain !== "string" || typeof parsed.terms[1]?.domain !== "string") {
    throw new Error("digest-agy: payload JSON must contain terms[0..1] with valid domain fields");
  }
  return parseDailyDigestPayload(raw, {
    date,
    targetDomains: [parsed.terms[0].domain, parsed.terms[1].domain],
    coveredTerms: [],
  });
}

async function cmdRender(flags: Map<string, string | boolean>): Promise<void> {
  const inputPath = stringFlag(flags, "input");
  const outDir = resolve(stringFlag(flags, "out") ?? "local/agy-digest-out");
  if (!inputPath) throw new Error("digest-agy: render requires --input <jsonPath>");

  const payload = loadAndValidatePayload(inputPath);
  const cards = await renderDailyDigestCards(payload);
  mkdirSync(outDir, { recursive: true });
  const card1 = join(outDir, "card-1.png");
  const card2 = join(outDir, "card-2.png");
  writeFileSync(card1, cards[0]);
  writeFileSync(card2, cards[1]);
  console.log(JSON.stringify({
    ok: true,
    date: payload.date,
    card1,
    card2,
    bytes: [cards[0].length, cards[1].length],
  }, null, 2));
}

function cmdPublish(flags: Map<string, string | boolean>): void {
  const inputPath = stringFlag(flags, "input");
  const cardsDir = resolve(stringFlag(flags, "cards-dir") ?? "local/agy-digest-out");
  const sshHost = stringFlag(flags, "ssh") ?? DEFAULT_SSH_HOST;
  const modelId = stringFlag(flags, "model") ?? "agy-hydrogen";
  const force = flags.get("force") === true;
  if (!inputPath) throw new Error("digest-agy: publish requires --input <jsonPath>");

  const payload = loadAndValidatePayload(inputPath);
  const png1 = readFileSync(join(cardsDir, "card-1.png"));
  const png2 = readFileSync(join(cardsDir, "card-2.png"));
  if (png1.length < 8 || png2.length < 8
    || png1.subarray(0, 8).toString("hex") !== PNG_MAGIC_HEX
    || png2.subarray(0, 8).toString("hex") !== PNG_MAGIC_HEX) {
    throw new Error("digest-agy: card-1.png or card-2.png is not a valid PNG");
  }

  const bundleId = randomUUID();
  const localBundle = join(tmpdir(), `voiceroom-agy-publish-${bundleId}.json`);
  const remoteBundle = `/tmp/voiceroom-agy-publish-${bundleId}.json`;
  writeFileSync(localBundle, JSON.stringify({
    payload,
    cardsBase64: [png1.toString("base64"), png2.toString("base64")],
    force,
    modelId,
  }), "utf8");

  try {
    execFileSync(
      "scp",
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", localBundle, `${sshHost}:${remoteBundle}`],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const remoteScript = `
set -euo pipefail
trap 'rm -f "${remoteBundle}"' EXIT
node - <<'EOF'
const fs = require('node:fs');
const envText = fs.readFileSync('/etc/voiceroom/room.env', 'utf8');
let token = '';
for (const line of envText.split(/\\r?\\n/)) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) continue;
  const idx = trimmed.indexOf('=');
  if (idx <= 0) continue;
  if (trimmed.slice(0, idx).trim() === 'ROOM_QQ_A_TOKEN') {
    token = trimmed.slice(idx + 1).trim().replace(/^(['"])(.*)\\1$/, '$2');
    break;
  }
}
if (!token) throw new Error('ROOM_QQ_A_TOKEN missing in /etc/voiceroom/room.env');
const cfg = JSON.parse(fs.readFileSync('/etc/voiceroom/room.lifecycle.json', 'utf8'));
const port = Number(cfg.port || 3011);
const body = fs.readFileSync('${remoteBundle}', 'utf8');
fetch('http://127.0.0.1:' + port + '/internal/digest/publish', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
  body,
  signal: AbortSignal.timeout(30000),
}).then(async res => {
  const txt = await res.text();
  if (!res.ok) {
    console.error(txt);
    process.exit(1);
  }
  console.log(txt);
}).catch(err => {
  console.error(err && err.message ? err.message : String(err));
  process.exit(1);
});
EOF
`;
    const response = runRemoteBash(sshHost, remoteScript).trim();
    console.log(response);
  } finally {
    try { rmSync(localBundle, { force: true }); } catch { /* Best-effort cleanup. */ }
  }
}

async function main() {
  const { flags, positionals } = parseFlags(process.argv.slice(2));
  const sub = positionals[0];
  if (sub === "state") {
    cmdState(flags);
  } else if (sub === "render") {
    await cmdRender(flags);
  } else if (sub === "publish") {
    cmdPublish(flags);
  } else {
    throw new Error("usage: digest-agy <state|render|publish> [options]");
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
