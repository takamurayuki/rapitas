# Project reference

This file is part of `.claude/CLAUDE.md` §2 and §3 and has the same priority as those sections. Read only the section that matches your current work.

## Dev server startup

`rapitas-desktop/scripts/dev.js` (`npm run dev:tauri`, desktop / SQLite) handles on each start:

1. Pin the checkout to the primary branch (`RAPITAS_PRIMARY_BRANCH`, default `develop`)
   then fast-forward it to its upstream (`rapitas-desktop/scripts/dev-pull.cjs`; skipped with a printed reason when the tree is dirty, diverged or offline — the launch continues; off with `--no-pull` or `RAPITAS_DEV_PULL=0`; never on `--stop`)
2. Kill stale rapitas processes and free ports 3001/3000 (identity-guarded: only rapitas-owned node/bun processes are killed)
3. `bun run db:prepare:sqlite` — regenerate the SQLite init SQL and the SQLite Prisma client (skipped when the schema hash is unchanged); the backend applies the init SQL to the desktop DB on boot (`rapitas-backend/config/desktop-sqlite.ts`)
4. Start the backend (`bun run dev:stable`), wait for it to be ready, then start the frontend (`pnpm run dev`)

`bun run dev` in `rapitas-backend` (`scripts/dev.ts`, used for the web / PostgreSQL stack) instead runs `prisma db push --skip-generate` + `prisma generate` for the active provider via `scripts/dev/prisma-sync.ts` before starting the server.

## Documentation style

Docs must describe the current code. When you change behaviour, update the
affected docs in the same PR. Write plain prose in the doc's language
(Japanese or English):

- Headings are short noun phrases without decoration; each section opens with
  its conclusion or purpose.
- No emoji. Status is words (対応済み / 未対応 / 一部, Done / Not done); task
  lists are `- [ ]` / `- [x]`; good/bad examples are labelled Good / Bad
  (良い例 / 悪い例).
- Callouts use GitHub alerts: `> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`,
  `> [!WARNING]`, `> [!CAUTION]`.
- Comparisons and options are tables, procedures are numbered lists, parallel
  items are bullets.
- Bold only key terms. No exclamation marks, closing pleasantries or repeated
  summary sections. One idea per sentence; same term for the same thing.
- Diagrams (flows, sequences, states, architecture) are ```` ```mermaid ````
  blocks; directory trees stay plain text trees.

`scripts/docs/check-docs-style.cjs` (CI step `Docs follow the style rules`)
fails on emoji and box-drawing diagrams outside `docs/archive/`; literal UI or
tool output goes in `scripts/docs/docs-style-ignore.json` with a reason.
`scripts/docs/check-docs-drift.cjs` checks paths, scripts, versions and env vars.

## Commit message format

```
<type>(<scope>): <description, ideally under 50 chars>

<body — optional>

#<issue-number>
```

Types (enforced by `commitlint.config.js` via the `.husky/commit-msg` hook): `feat` `fix` `docs` `style` `refactor` `test` `chore` `perf` `ci` `revert`.
commitlint warns when the subject exceeds 72 characters and when the scope is not in its `scope-enum`; scope must be kebab-case.
Language: English only. Use imperative mood ("Add", not "Added").
