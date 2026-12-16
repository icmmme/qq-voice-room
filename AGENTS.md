# qq-voice-room — Repository Harness

## Truth Hierarchy

1. **Local = Code**: source, types, `package.json`, SQLite schema, and tests are the single source of truth. Do not restate file maps, cache commit hashes/test counts, or commit personal machine paths in Markdown.
2. **External = Live Query**: inspect live host, VPS, NapCat, or GitHub state via commands. Stop and ask the user if access is unavailable rather than guessing.

## Standard Verification

Use PowerShell with `npm.cmd` (if `npm.ps1` is blocked):

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd run ci:hygiene
npm.cmd run test:ci-scripts
npm.cmd run typecheck
npm.cmd test
npm.cmd run demo
```

GitHub Actions (`Product CI`, `.github/workflows/product-ci.yml`) runs repository hygiene, CI script tests, `npm.cmd run build`, all compiled `dist/tests/*.test.js` suites, and `node dist/scripts/demo.js` on PRs and pushes to `main`.

## Redlines

- Never read or commit `.env` files, API keys, OneBot tokens, Fish reference IDs, private personas, or personal machine paths.
- Never run tests against production `room.sqlite` or restart a live service without explicit Owner authorization.
- Keep `room.sqlite` schema v11 backwards-compatible; back up before any migration.
- Treat platform ACKs and real QQ client playback separately; synthetic tests do not substitute for real-client verification.

## Documentation Maintenance

Every user-visible feature, command, mode, architecture, or behavior change MUST update the relevant docs in the same commit before pushing:

- `README.md`: public capabilities, setup/env references, and owner control commands.
- `skills/project-meta/overview.md`: runtime bot self-awareness overview when architecture, modes, or capabilities change.
- `skills/project-meta/changelog.md`: concise entry under the current date.

Follow the Truth Hierarchy & Redlines above: never write secrets, raw QQ IDs, live IPs, cached test counts, commit hashes, or personal machine paths into docs.

## Engineering Skills

- [voice-room-invariants](.agents/skills/voice-room-invariants/SKILL.md): delivery ledger, audio fence, context/memory/vision privacy, schema, and test hygiene.
- [ops-deploy](.agents/skills/ops-deploy/SKILL.md): live status queries, network binding boundaries, resilience, and rollback.
- Note: `skills/*/SKILL.md` are hot-reloaded runtime bot skills, separate from `.agents/skills/`.
