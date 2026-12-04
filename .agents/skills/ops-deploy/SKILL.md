---
name: ops-deploy
description: >-
  Live status query pointers, authorization redlines, network binding boundaries, and resilience
  rules for qq-voice-room. Read before checking live state, configuring NapCat/QR portal, or deploying.
---

# Ops & Deploy

## Authorization Redlines

- Never read or commit `.env` files, API keys, OneBot tokens, Fish reference IDs, private personas, or personal machine paths.
- Never run tests against production `room.sqlite` or restart a live service without explicit Owner authorization.

## Live Status Queries

Never guess or cache live environment state in Markdown. Query directly when authorized:
- **Local config & readiness**: `npm.cmd run room:doctor`
- **Repository state**: `git status -sb`, `git log -n 5 --oneline`
- **Linux VPS services**: `systemctl status voiceroom voiceroom-qr-portal`, `docker ps`

If credentials, host access, or live tools are unavailable, stop and ask the user rather than guessing.

## Network & Security Boundaries

- **Private WS bind only**: `ROOM_WS_HOST` must bind loopback (`127.0.0.1`) or private/bridge interfaces only; never allow `0.0.0.0`.
- **QR Portal**: `qr-portal` requires token authentication and queries the Docker Unix socket directly (avoid spawning `docker` CLI repeatedly to prevent memory spikes).
- **Host proxy bypass**: keep QQ/NapCat endpoints on `DIRECT` bypass rules in local proxy configs.

## Resilience & Rollback

- Rely on the 60s `get_status` zombie-account probe, dual-account ingress failover, mutual QR rescue (`/room qr`), and `qr-portal` alerts rather than manual restarts.
- Before any release cutover, keep the previous release directory intact for instant rollback.
