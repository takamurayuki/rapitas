/**
 * runtime-smoke/runtime-server-registry-lifecycle
 *
 * Spawn and stop/verify logic for the workdir-scoped runtime server registry.
 * Split out of worktree-server-registry.ts so the state machine's two most
 * complex operations — bringing a server up and confirming it is actually
 * down before releasing the workdir — live in one focused module.
 */
import { inspectRuntimeDirectory } from './runtime-directory-occupancy';
import {
  cleanupStaleRuntime,
  defaultStaleCleanupDeps,
  extractFixedPorts,
  fixedPortOf,
  RuntimeEnvBlockedError,
} from './runtime-stale-cleanup';
import { recordLaunchLock, recordLaunchProcesses } from './runtime-launch-history';
import { classifyEnvCause } from './runtime-env-cause';
import { readRuntimeBootId } from './runtime-boot-identity';
import { checkRuntimeStartScript } from './runtime-start-preflight';
import { withRuntimeLaunchLock } from './runtime-launch-lock';
import { stopRuntimeProcesses } from './runtime-process-stop';
import {
  describeStartOwnershipLoss,
  extendOwnedRuntimeTree,
  forgetReusedIdentities,
  inspectOwnedRuntimeTree,
} from './runtime-process-identity';
import { readRuntimeProcessSnapshot, ownsRuntimePort } from './runtime-process-snapshot';
import {
  ListenerOwnershipError,
  describeListenerOwnership,
} from './runtime-listener-ownership-error';
import { randomUUID } from 'crypto';
import { createLogger } from '../../../../config/logger';
import { allocateFreePort, launchApp, waitForHealthy } from './app-launcher';
import { substitutePort, type RuntimeConfig } from './runtime-config';
import {
  cancelIdleTimer,
  failure,
  IDLE_STOP_MS,
  nextGeneration,
  registry,
  STOP_VERIFY_TIMEOUT_MS,
  type AcquireResult,
  type RegistryEntry,
} from './runtime-server-registry-types';
import {
  persistActive,
  persistQuarantine,
  persistRemoval,
  persistStartingIntent,
} from './runtime-server-registry-persistence';

const log = createLogger('runtime-smoke:registry');

/**
 * Poll period of the startup ownership tracker. Was 2.5 s: a full WMI snapshot
 * each time held a core during every dev-server startup (2026-12-07). Long-lived
 * descendants are still caught, and the ready snapshot extends the tree once
 * more. Mutable only so timer-driven tests can shorten it.
 */
export const startupTracking = { intervalMs: 10_000 };

export function scheduleIdleStop(entry: RegistryEntry): void {
  cancelIdleTimer(entry);
  const timer = setTimeout(() => {
    if (entry.leases.size === 0 && entry.state === 'active') {
      void stopOwnedAndVerify(entry, 'idle-timeout');
    }
  }, IDLE_STOP_MS);
  timer.unref?.();
  entry.idleTimer = timer;
}

/**
 * Stop an entry with recorded OS identities and verify the
 * process actually exited before dropping the registry record. A stop signal
 * that we cannot confirm took effect leaves the entry `quarantined` — future
 * acquireRuntimeServer() calls for the same workdir fail closed (bounded
 * wait, never a duplicate spawn) instead of assuming the workdir is free.
 *
 * @param entry - Entry whose owned processes must be verified. / 対象エントリ
 * @param reasonLabel - Short cause, for logs/quarantine diagnostics. / 停止理由
 * @returns True once verified stopped (registry entry removed). / 停止確認できたか
 */
export async function stopOwnedAndVerify(
  entry: RegistryEntry,
  reasonLabel: string,
): Promise<boolean> {
  if (!entry.identities?.length) {
    entry.state = 'quarantined';
    entry.quarantineReason = '停止対象の所有情報がありません';
    return false;
  }
  if (entry.state === 'stopping' && entry.stopPromise) {
    await entry.stopPromise;
    return !registry.has(entry.key) || registry.get(entry.key)?.state !== 'quarantined';
  }
  entry.state = 'stopping';

  const run = (async (): Promise<void> => {
    entry.app?.markStopRequested?.();
    const result = await stopRuntimeProcesses(
      entry.identities ?? [],
      async (identities) => {
        entry.identities = identities;
        // 停止層が直前に確認した子孫も、シグナルを送る前に履歴へ残す。
        await recordLaunchProcesses(entry.workdir, identities, 'observed');
        await persistQuarantine(entry);
      },
      STOP_VERIFY_TIMEOUT_MS,
    );
    entry.identities = result.identities;
    if (!result.stopped) {
      entry.state = 'quarantined';
      entry.quarantineReason = `${reasonLabel}: ${result.reason}`;
      log.warn(
        { key: entry.key, reason: result.reason },
        '[registry] stop unconfirmed; spawn remains prohibited',
      );
      await persistQuarantine(entry);
      return;
    }
    const afterStop = await readRuntimeProcessSnapshot();
    if (
      !afterStop.listeners ||
      afterStop.listeners.some((listener) => listener.port === entry.port)
    ) {
      entry.state = 'quarantined';
      entry.quarantineReason = '停止後のポート解放を確認できません';
      await persistQuarantine(entry);
      return;
    }
    const directory = await inspectRuntimeDirectory(entry.workdir, afterStop.processes);
    if (!directory.free) {
      entry.state = 'quarantined';
      entry.quarantineReason = directory.reason;
      await persistQuarantine(entry);
      return;
    }
    // Persist removal before relinquishing the in-memory exclusion.
    await persistRemoval(entry.key);
    if (registry.get(entry.key) === entry) registry.delete(entry.key);
    log.info({ key: entry.key, reasonLabel }, '[registry] server stopped and verified');
  })();
  const guardedStop = run.catch((error) => {
    entry.state = 'quarantined';
    entry.quarantineReason = `停止後の所有情報を確定できません: ${String(error)}`;
    log.error(
      { err: error, key: entry.key },
      '[registry] stop cleanup failed; ownership remains held',
    );
  });
  entry.stopPromise = guardedStop;
  await guardedStop;
  return registry.get(entry.key)?.state !== 'quarantined';
}

/**
 * Spawn a brand-new server for a workdir with no existing entry. Registers a
 * `starting` entry FIRST (before any await) so every concurrent caller for
 * the same key sees it and awaits this same promise instead of racing a
 * second spawn — the core fix for task 906's duplicate-launch failure.
 */
export async function spawnNewEntry(
  key: string,
  workdir: string,
  cfg: RuntimeConfig,
  fp: string,
  label?: string,
): Promise<AcquireResult> {
  const entry: RegistryEntry = {
    key,
    workdir,
    state: 'starting',
    configFingerprint: fp,
    leases: new Set(),
    generation: nextGeneration(),
  };
  registry.set(key, entry);
  const myGeneration = entry.generation;
  let launchAttempted = false;
  let reachedReady = false;

  const run = (async (): Promise<AcquireResult> => {
    entry.bootId = await readRuntimeBootId();
    await persistStartingIntent(key, workdir, fp, entry.bootId);
    await checkRuntimeStartScript(cfg.start, workdir);
    // Leftovers of an earlier launch from this worktree are stopped here (inside
    // the registry's exclusion: no entry exists, so no borrower is disturbed);
    // a port/lock we cannot clear is an environment cause, not an app failure.
    const otherOwned = new Set<number>(
      [...registry.values()]
        .filter((other) => other.key !== key)
        .flatMap((other) => other.identities?.map((identity) => identity.pid) ?? []),
    );
    const cleanup = await cleanupStaleRuntime(workdir, cfg, {
      ...defaultStaleCleanupDeps,
      excludePids: otherOwned,
    });
    if (!cleanup.ok) throw new RuntimeEnvBlockedError(cleanup.cause, cleanup.reason);
    if (entry.startCancelled) throw new Error('Startup cancelled before spawn');
    const { app, port, baseUrl } = await withRuntimeLaunchLock(async () => {
      if (entry.startCancelled) throw new Error('Startup cancelled before port allocation');
      const port = fixedPortOf(cfg.url) ?? (await allocateFreePort());
      if (entry.startCancelled) throw new Error('Startup cancelled during port allocation');
      const parsedUrl = new URL(substitutePort(cfg.url, port));
      if (parsedUrl.hostname === 'localhost') parsedUrl.hostname = '127.0.0.1';
      const baseUrl = parsedUrl.toString().replace(/\/$/, '');
      launchAttempted = true;
      const app = launchApp(substitutePort(cfg.start, port), workdir, port);
      entry.app = app;
      entry.port = port;
      entry.baseUrl = baseUrl;
      return { app, port, baseUrl };
    });
    const snapshot = await readRuntimeProcessSnapshot();
    const root = snapshot.processes.find((p) => p.pid === app.pid);
    if (!root || app.hasExited() || !root.birth || !root.command) {
      throw new Error('Spawned process identity cannot be confirmed');
    }
    entry.identities = extendOwnedRuntimeTree([root], snapshot.processes);
    // Proof that THIS launch started the process — written before anything can fail
    // and kept after the registry entry is gone (it is what a later cleanup trusts).
    await recordLaunchProcesses(workdir, [root], 'root', { fixedPorts: extractFixedPorts(cfg) });
    await persistActive(entry, app.pid);

    log.info({ key, workdir, port, label }, '[registry] spawning new server for workdir');
    let trackingError: unknown;
    let tracking: Promise<void> | undefined;
    // A snapshot that cannot be TAKEN is an infrastructure hiccup, not evidence
    // that ownership is unsafe. Aborting the launch on the first one is what
    // kept runtime smoke unverified from 09-22: the enumeration occasionally
    // exceeded its ceiling while the dev server compiled, and the launch died
    // even though the app was fine. Stay strict about the answer (an unsafe
    // tree still aborts at once) and tolerant about failing to get one — but
    // only briefly, since prolonged blindness means ownership is unverifiable.
    const MAX_CONSECUTIVE_SNAPSHOT_FAILURES = 3;
    let consecutiveSnapshotFailures = 0;
    const tracker = setInterval(() => {
      if (tracking) return;
      tracking = (async () => {
        let current: Awaited<ReturnType<typeof readRuntimeProcessSnapshot>>;
        try {
          // NOTE: process-only — the listener table costs ~1 s CPU per read and the
          // launch snapshot's protected PIDs still apply (merged below); the ready
          // check re-reads listeners before anything is trusted (2026-12-07).
          current = await readRuntimeProcessSnapshot({ listeners: false });
          for (const pid of snapshot.protectedPids) current.protectedPids.add(pid);
          consecutiveSnapshotFailures = 0;
        } catch (error) {
          consecutiveSnapshotFailures++;
          log.warn(
            { key, workdir, label, consecutiveSnapshotFailures, err: error },
            '[registry] startup process snapshot failed — retrying',
          );
          if (consecutiveSnapshotFailures >= MAX_CONSECUTIVE_SNAPSHOT_FAILURES) throw error;
          return;
        }
        // A reused PID means that helper already exited; forgetting it keeps a
        // short-lived child from aborting a healthy launch (task 520).
        const identities = extendOwnedRuntimeTree(
          forgetReusedIdentities(entry.identities ?? [], current.processes),
          current.processes,
        );
        const inspected = inspectOwnedRuntimeTree(
          identities,
          current.processes,
          current.protectedPids,
        );
        if (!inspected.safe)
          throw new Error(`Startup process tracking failed: ${inspected.reason}`);
        if (identities.length !== entry.identities?.length) {
          entry.identities = identities;
          await persistActive(entry, app.pid);
        }
      })()
        .catch((error) => {
          trackingError = error;
        })
        .finally(() => {
          tracking = undefined;
        });
    }, startupTracking.intervalMs);
    tracker.unref?.();
    try {
      reachedReady = await waitForHealthy(
        `${baseUrl}${cfg.healthPath}`,
        cfg.readyTimeoutMs,
        { workdir, label },
        () => app.hasExited() || entry.startCancelled === true || trackingError !== undefined,
        () =>
          app.hasExited()
            ? `app_exited(code=${app.exitCode()})`
            : entry.startCancelled === true
              ? 'start_cancelled'
              : 'ownership_tracking_failed',
      );
    } finally {
      clearInterval(tracker);
      await tracking;
    }
    if (trackingError) throw trackingError;
    if (registry.get(key)?.generation !== myGeneration) {
      // Nothing else in this module removes/replaces a 'starting' entry, but
      // guard the invariant anyway rather than silently leak app's process.
      await stopOwnedAndVerify(entry, 'startup-failure');
      return failure('内部状態が更新されたため中断しました', {
        logs: app.logs(),
        exitCode: app.exitCode(),
        hasExited: app.hasExited(),
      });
    }

    if (!reachedReady || entry.startCancelled) {
      // A launch that died on a taken port/lock says so in its log: an environment
      // cause, not evidence about the app.
      const logs = app.logs();
      const exitedBeforeStop = app.hasExited();
      const logCause =
        classifyEnvCause({
          text: logs.join('\n'),
          reachedReady,
          exitedBeforeReady: !reachedReady && exitedBeforeStop,
        }) ?? undefined;
      const result = failure(
        `アプリが ${cfg.readyTimeoutMs / 1_000}s 以内に起動しませんでした (${baseUrl}${cfg.healthPath} 無応答)`,
        {
          logs,
          exitCode: app.exitCode(),
          hasExited: exitedBeforeStop,
          unverifiable: logCause ? true : undefined,
          cause: logCause,
        },
      );
      await stopOwnedAndVerify(entry, 'startup-failure');
      return result;
    }

    const readySnapshot = await readRuntimeProcessSnapshot();
    entry.identities = extendOwnedRuntimeTree(entry.identities ?? [], readySnapshot.processes);
    const readyIdentity = inspectOwnedRuntimeTree(
      entry.identities,
      readySnapshot.processes,
      readySnapshot.protectedPids,
    );
    if (!readyIdentity.safe || readyIdentity.alive.length === 0)
      throw new Error(describeStartOwnershipLoss(readyIdentity));
    if (!ownsRuntimePort(readySnapshot, readyIdentity.alive, port))
      throw new ListenerOwnershipError(
        describeListenerOwnership(
          readySnapshot,
          readyIdentity.alive.map((identity) => identity.pid),
          port,
        ),
      );
    // Children (e.g. the real server behind a shell) and the lock holder only exist now.
    await recordLaunchProcesses(workdir, readyIdentity.alive, 'observed');
    const lockInfo = await inspectRuntimeDirectory(workdir, readySnapshot.processes);
    const lockOwner = readyIdentity.alive.find((p) => p.pid === lockInfo.pid);
    if (lockInfo.path && lockOwner) {
      await recordLaunchLock(workdir, {
        path: lockInfo.path,
        pid: lockOwner.pid,
        birth: lockOwner.birth,
      });
    }
    entry.state = 'active';
    const lease = randomUUID();
    entry.leases.add(lease);
    await persistActive(entry, app.pid);
    return { ok: true, baseUrl, port, lease, logs: () => app.logs() };
  })();

  const guardedRun = run.catch(async (error) => {
    if (!launchAttempted) {
      // No process was created. Releasing a cancelled reservation needs only
      // durable removal; treating it as an unknown process would block every
      // later request for this worktree after an ordinary cancellation.
      try {
        await persistRemoval(key);
        if (registry.get(key) === entry) registry.delete(key);
        return failure(String(error), {
          unverifiable: true,
          cause: error instanceof RuntimeEnvBlockedError ? error.envCause : undefined,
        });
      } catch (cleanupError) {
        log.error({ err: cleanupError, key }, '[registry] reservation removal failed');
      }
    }
    // Persistence failure must never turn into a success lease or an empty
    // workdir. Retain the process handle for identity-aware cleanup/recovery.
    entry.state = 'quarantined';
    entry.leases.clear();
    entry.quarantineReason = `起動または所有情報保存に失敗: ${String(error)}`;
    log.error(
      {
        err: error,
        key,
        diagnostics: error instanceof ListenerOwnershipError ? error.diagnostics : undefined,
      },
      '[registry] start failed — workdir quarantined',
    );
    if (entry.identities?.length) {
      await stopOwnedAndVerify(entry, 'start-error');
    } else if (entry.app) {
      // OS-snapshot identity confirmation never succeeded (e.g. the "Spawned
      // process identity cannot be confirmed" throw before line 184), so
      // stopOwnedAndVerify() cannot run — it requires entry.identities. The
      // launched child process itself is still known via entry.app (its real
      // PID from child_process.spawn()), so fall back to killing it directly
      // instead of leaving it as an unreferenced leak.
      // 停止操作による終了と、アプリ自身の起動失敗を取り違えない。
      const exitedBeforeStop = entry.app.hasExited();
      const logs = entry.app.logs();
      const cause =
        classifyEnvCause({
          text: logs.join('\n'),
          reachedReady,
          exitedBeforeReady: !reachedReady && exitedBeforeStop,
        }) ?? undefined;
      entry.app.stop();
      if (entry.app.hasExited()) {
        // The only process this reservation ever launched is gone — it died
        // before its identity could be read (task 1055: `next dev` exited 1 on
        // a missing module). Nothing is left to own, so a lasting quarantine
        // would only turn every later verification of this worktree into
        // "unverifiable" (1055 was blocked twice on it). Release instead.
        try {
          await persistRemoval(key);
          if (registry.get(key) === entry) registry.delete(key);
          return failure(`起動に失敗しました: ${String(error)}`, {
            unverifiable: cause || !exitedBeforeStop ? true : undefined,
            cause,
            logs,
            exitCode: entry.app.exitCode(),
            hasExited: true,
          });
        } catch (cleanupError) {
          log.error({ err: cleanupError, key }, '[registry] dead-launch release failed');
        }
      }
    }
    return failure(entry.quarantineReason, {
      unverifiable: true,
      cause: 'quarantined',
      logs: entry.app?.logs(),
      exitCode: entry.app?.exitCode(),
      hasExited: entry.app?.hasExited(),
    });
  });
  entry.startPromise = guardedRun;
  return guardedRun;
}
