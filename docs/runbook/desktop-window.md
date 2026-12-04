# Runbook: desktop window

Failures of the Tauri window and its dev server.
Part of the [Runbook](../RUNBOOK.md); section numbers are the Runbook's.

---

## 12. Desktop window left on the error page after a frontend recycle

**Symptom:** The desktop window shows WebView2's own "このページに到達できません"
/ "can't reach this page" and stays there. Seen right after restarting the
backend when that restart followed a `git pull`.

**Diagnosis:** Two independent facts combine.

1. `restartBackendInner` (`rapitas-desktop/scripts/dev-stack/backend/restart.cjs`) ends by calling
   `frontendNextCacheIsStale()`, which compares `git rev-parse HEAD` against
   `rapitas-desktop/.data/.next-build-ref`. A `git pull` moves HEAD, so the
   check reports drift and `restartFrontend('next-cache-drift-after-backend-restart')`
   recycles the frontend — correct behaviour, it stops a stale `.next` from
   being served (see [§10](../RUNBOOK.md#10-stale-node_modules-after-package-changes) and the 2026-08-05 CPU spin).
2. The recovery in `src-tauri/src/dev_server_wait.rs` used to be armed **only**
   from Tauri's `setup` hook (`app_setup.rs`), returning early when :3000 was
   already listening — so it covered a cold app launch and nothing else.
   **Fixed 2026-10-19:** it is now a standing watcher that re-navigates on each
   confirmed :3000 down→up transition, so a recycled frontend brings the window
   back on its own. While the server is up it probes every 5 s; after any miss,
   every 500 ms. `restartFrontend` therefore keeps :3000 down for at least 8 s
   so the stop is always seen. Both sides must be current: relaunch the whole app
   (`dev.js`) and rebuild Tauri (the watcher). If you are on a build from before
   2026-10-19, the manual fix below still applies.

Before the 2026-10-19 fix, restarting the backend did not restart `rapitas.exe`.
The window outlived the frontend it was pointed at, the port died under it,
and no code path re-navigated it. Measured on the 2026-10-15 17:38 restart, from process
start times:

```
11:09:10  rapitas.exe / msedgewebview2   window created, setup ran, :3000 was up → armed nothing
17:38:34  bun            backend restarted
17:38:37  node           frontend recycled (.next-build-ref rewritten at 17:38:37.402)
```

**Fix:** Reload the window — any navigation re-runs it against the new dev
server. Nothing is broken underneath; the backend and frontend are both
healthy by then.

```bash
# Confirm both servers are actually up before blaming the window
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3001/agents/system-status
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/
```

> Was deliberately not fixed (2026-10-15): the window only opened on the first
> restart after a pull, and one manual reload cleared it. That reasoning
> assumed a pull meant someone was at the keyboard. It stopped holding once the
> loop pulls and restarts unattended (`restartOnAutoRunDry` plus the automated
> primary sync) — on 2026-10-19 a window sat dead for about forty minutes with
> nobody to reload it. `dev_server_wait` is now the standing watcher that note
> described.
>
> The symptom can still reach you from a stale `rapitas.exe`: the watcher is
> Rust, so a desktop binary built before 2026-10-19 does not have it. Reload
> once, and rebuild when convenient.
