# Runbook

Operational playbook for **common failures** in rapitas development. Each
entry: symptom → diagnosis → fix. Stay close to root causes; use the destructive
commands at the bottom of each section only as a last resort.

> If you encounter a new failure mode, add a section here. The runbook only
> stays useful if it grows.

---

## Quick reference

| Symptom | Section |
|---|---|
| Backend won't start, `EADDRINUSE :3001` | [§1 Port conflict](#1-port-conflict-30003001) |
| Frontend connects but API calls 500 | [§2 Backend crashed silently](#2-backend-crashed-silently) |
| `prisma generate` errors / type mismatch | [§3 Prisma client out of sync](#3-prisma-client-out-of-sync) |
| `Can't reach database server` | [§4 PostgreSQL not running](#4-postgresql-not-running) |
| Browser smoke checks or screenshots hang on Windows | [§5 Bun + Playwright pipe hang](#5-bun--playwright-pipe-hang-windows) |
| `pnpm lint` fails on a file you didn't touch | [§6 Husky bypassed earlier](#6-husky-was-bypassed-on-an-earlier-commit) |
| `prisma db push` reports schema drift | [§7 Schema drift](#7-schema-drift-after-pulling-develop) |
| Workflow files (research.md / plan.md) missing | [§8 Workflow API not used](#8-workflow-files-missing-or-out-of-sync) |
| Tauri sidecar binary not found | [§9 Backend binary missing in CI](#9-backend-sidecar-binary-missing-in-tauri-build) |
| `make`/`npm` says scripts not found | [§10 Stale node_modules](#10-stale-node_modules-after-package-changes) |
| API 500 `column ... does not exist` after a schema change | [§11 Dev schema not applied](#11-dev-schema-change-not-applied-column-does-not-exist) |
| Desktop window shows "can't reach this page" after a restart that followed a `git pull` | [§12 Window left on the error page](#12-desktop-window-left-on-the-error-page-after-a-frontend-recycle) |
| Antimalware Service Executable or "Inventory and Compatibility Appraisal" uses a lot of CPU | [runbook/windows-defender.md](runbook/windows-defender.md) |
| A merged change has no effect; the backend behaves like the old code | [lessons: merged code is not running code](lessons/dev-loop-hazards.md#merged-code-is-not-running-code) |
| A check is green and the problem is still there | [lessons: gates that do not measure](lessons/gates-that-do-not-measure.md) |

> This runbook is for failures that announce themselves. For failures that
> stayed **silent** — a gate that passes without checking, a number reported
> before it was measured — see [docs/lessons/](lessons/README.md).

---

## 1. Port conflict (3000/3001)

**Symptom:** `Error: listen EADDRINUSE: address already in use 0.0.0.0:3001`
(or `:3000`).

**Diagnosis:** A previous backend or frontend process did not exit cleanly.

**Fix:**

```bash
# Find the process
# macOS / Linux
lsof -ti:3001 | xargs kill -9
lsof -ti:3000 | xargs kill -9

# Windows (PowerShell)
Get-NetTCPConnection -LocalPort 3001 | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
```

> [!WARNING]
> **Read CLAUDE.md §1 first.** When working as an AI agent, killing port
> 3001 may sever your own connection to the workflow API. Verify the PID is
> NOT the agent's parent before killing.

The dev startup script (`rapitas-desktop/scripts/dev.js`) auto-cleans zombie
processes; if the cleanup fails, this manual step is the fallback.

---

## 2. Backend crashed silently

**Symptom:** Frontend loads, but every API call returns 500 / `Failed to fetch`.

**Diagnosis:** The backend process exited but the frontend kept running. Most
common causes: uncaught promise rejection, OOM in a worker, Prisma connection
loss.

**Fix:**

```bash
# Check backend logs. Full output goes to the console (the dev.js / terminal
# window); warn/error/fatal entries are also appended as NDJSON to a daily file
# (rapitas-backend/config/logger.ts):
#   $RAPITAS_DATA_DIR/logs/backend-YYYY-MM-DD.log   (default ~/.rapitas/logs/)
# rapitas-desktop/scripts/dev.js sets RAPITAS_DATA_DIR=rapitas-desktop/.data, so
# for the desktop dev stack look in rapitas-desktop/.data/logs/.
tail -n 200 ~/.rapitas/logs/backend-$(date +%F).log

# Restart only the backend
make backend
```

If the crash repeats, run with verbose logging:

```bash
cd rapitas-backend && LOG_LEVEL=debug bun run dev
```

---

## 3. Prisma client out of sync

**Symptom:** type errors on `PrismaClient` after pulling.
Diagnosis and fix: [runbook/database.md](runbook/database.md#3-prisma-client-out-of-sync).

---

## 4. PostgreSQL not running

**Symptom:** `Can't reach database server at localhost:5432`.
Diagnosis and fix: [runbook/database.md](runbook/database.md#4-postgresql-not-running).

---

## 5. Bun + Playwright pipe hang (Windows)

**Symptom:** Browser smoke checks / screenshots hang forever; Playwright never returns.

**Diagnosis:** Known Bun bug — `--remote-debugging-pipe` is broken in the Bun
runtime on Windows. Tracked at
[oven-sh/bun#23826](https://github.com/oven-sh/bun/issues/23826).

**Fix:** Already mitigated. Playwright runs in a Node.js subprocess
(`rapitas-backend/services/agents/verification/runtime-smoke/playwright-worker.mjs`,
spawned by `playwright-worker-client.ts` next to it), not directly under Bun.
If you see this hang again, verify the worker is being spawned via Node:

```bash
grep -rn "playwright-worker.mjs" rapitas-backend/services/
```

If a new code path tries to call Playwright directly from Bun, route it
through the Node worker instead.

---

## 6. Husky was bypassed on an earlier commit

**Symptom:** `pnpm lint` or CI fails on a file you didn't touch in your PR.

**Diagnosis:** A previous commit landed with `--no-verify`, leaving lint
debt that lint-staged would have caught at commit time.

**Fix:**

```bash
# Auto-fix everything you can
make lint-fix

# Then commit only the fixes you understand
git add -p
git commit -m "chore(repo): fix lint debt from earlier bypass"
```

Do NOT use `--no-verify` to "make CI green" — that just kicks the can.

---

## 7. Schema drift after pulling develop

**Symptom:** `make dev` reports `Drift detected`.
Diagnosis and fix: [runbook/database.md](runbook/database.md#7-schema-drift-after-pulling-develop).

---

## 8. Workflow files missing or out of sync

**Symptom:** Agent reports `research.md` not found; status stuck at `draft`.

**Diagnosis:** Workflow files were written via the filesystem (mkdir / Write)
instead of the workflow API. CLAUDE.md §1 prohibits this — the API is the
only path that triggers status auto-transitions.

**Fix:**

```bash
# Re-save via the API
curl -X PUT http://localhost:3001/workflow/tasks/{taskId}/files/research \
  -H 'Content-Type: application/json' \
  -d '{"content":"<full content>"}'

# Verify
curl http://localhost:3001/workflow/tasks/{taskId}/files
```

If multiple files are out of sync, save them in the canonical order:
`research → plan → verify`.

---

## 9. Backend sidecar binary missing in Tauri build

**Symptom:** CI's `tauri-build` job fails with "binary not found at
`src-tauri/binaries/rapitas-backend-<target>`".

**Diagnosis:** `bun build --compile` failed silently, OR the post-build copy
step didn't run.

**Fix in CI:** The `tauri-build.yml` workflow already includes verification
steps (`Verify backend binary before configuration` for both Windows and
Unix). Read the job log for the listing of `src-tauri/binaries/`.

**Fix locally:**

```bash
node rapitas-desktop/scripts/build-backend.js
```

The script compiles the backend for the SQLite build and writes
`rapitas-desktop/src-tauri/binaries/rapitas-backend-<target-triple>`
(`rapitas-backend.exe-<target-triple>.exe` on Windows). The release config
only bundles files matching `binaries/rapitas-backend-*`, so a bare
`rapitas-backend` copied by hand is not picked up.

---

## 10. Stale node_modules after package changes

**Symptom:** `Cannot find module 'X'` even though `package.json` lists it,
or peer-dependency warnings on every install.

**Fix:**

```bash
make clean-deep   # removes all node_modules
make install      # reinstall
```

If only the root tools are broken:

```bash
rm -rf node_modules package-lock.json
npm install
```

---

## 11. Dev schema change not applied (column does not exist)

**Symptom:** API calls return HTTP 500 `column ... does not exist`.
Diagnosis and fix: [runbook/database.md](runbook/database.md#11-dev-schema-change-not-applied-column-does-not-exist).

---

## 12. Desktop window left on the error page after a frontend recycle

**Symptom:** the desktop window stays on "can't reach this page".
Diagnosis and fix: [runbook/desktop-window.md](runbook/desktop-window.md#12-desktop-window-left-on-the-error-page-after-a-frontend-recycle).

---

## Escalation

If none of the above resolves the issue:

1. **Search closed issues** at github.com/takamurayuki/rapitas/issues
2. **Check the most recent CI run** on `develop` to see if `develop` itself
   is broken
3. **Open an issue** with: symptom, exact command run, full error output,
   contents of `make env-check`, OS version
4. For **security issues**, do NOT open a public issue — see [SECURITY.md](../SECURITY.md)
