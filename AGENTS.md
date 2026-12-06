# ScanGo backend

Self-checkout kiosk API simulation: device sessions, scan, weight check, attendant interventions with staff sign-in,
idempotent writes, and receipts. Synthetic data on loopback only; no shopper identity and no real payment.

- Stack: native Node ESM (no build step), `node:sqlite`, zod. Entry `src/server.mjs`. Node 24.15.0 (`.nvmrc`).
- Ports: the owner's live app uses UI 5111 / API 5112 with `data/scango.sqlite`. Tests use 5113 / 5114.
  Never open, copy or migrate `data/scango.sqlite`; tests use `:memory:` or temp files.
- Content model: the API reads and validates `../scango-frontend/public/scango-model.json` (strict, `"version": 1`).
  Keep `public/scango.model.json` (legacy, unused) in place. Schema changes go to both repos together.
- Migrations: numbered, additive, in `src/migrations.mjs` (latest revision 4).
- Settings: `PORT`, `SCANGO_DB_PATH`, `SCANGO_ALLOWED_ORIGINS`, `SCANGO_ALLOWED_HOSTS` (hostnames, never `*`),
  `SCANGO_RATE_LIMIT_PER_MINUTE`. A stray `{"type":"shutdown"}` IPC message stops a process spawned with IPC.

Commands (use `npm.cmd` in PowerShell):

- `npm run check`, `lint`, `format:check`, `test`, `test:coverage` (90% overall, 95% on each critical file).
- Do not lower coverage gates, skip tests or raise timeouts.

Read first: [README.md](README.md), [docs/architecture.md](docs/architecture.md), [openapi.yaml](openapi.yaml).
