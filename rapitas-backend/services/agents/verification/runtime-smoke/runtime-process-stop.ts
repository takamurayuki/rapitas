/** Identity-aware stop; sending a signal is never proof of termination. */
import {
  extendOwnedRuntimeTree,
  inspectOwnedRuntimeTree,
  runtimeExecutableMismatch,
  type RuntimeProcessIdentity,
} from './runtime-process-identity';
import {
  readRuntimeProcessSnapshot,
  type RuntimeProcessSnapshot,
} from './runtime-process-snapshot';
import { killVerified, type KillReport, type KillRequest } from '../../process-kill/verified-kill';
import { appendKillAudit } from '../../../../../scripts/process-kill/verified-kill.cjs';
import { createLogger } from '../../../../config/logger';

const log = createLogger('runtime-smoke:process-stop');

export function auditRuntimeIdentityMismatch(
  row: RuntimeProcessIdentity,
  why: 'missing-exe' | 'exe-mismatch',
): void {
  log.warn({ pid: row.pid, why }, '[runtime-smoke] 停止対象の実行ファイル名を照合できません');
  appendKillAudit({
    ts: new Date().toISOString(),
    kind: 'self',
    source: 'runtime-smoke',
    reason: '身元の照合',
    command: `verified-kill pid=${row.pid}`,
    backendPolicy: 'protect',
    targets: [{ pid: row.pid, name: row.exe ?? '', birth: row.birth, result: 'unresolved', why }],
    host: { pid: process.pid, role: 'backend' },
  });
}

/**
 * One helper and listener query for the whole tree, with an OS handle per identity.
 *
 * NOTE: The PowerShell handle-and-birth check that lived here moved into the
 * shared verified kill (scripts/process-kill/verified-kill.cjs, task 1575), so
 * runtime-smoke and every other kill path apply the same rule and write the
 * same audit. The rule is unchanged: each handle's birth is re-checked before
 * Kill(), and the backend's port-3001 listener is never killed.
 *
 * @param identities - Owned processes to stop / 停止する所有プロセス
 * @param kill - Verified kill, injectable for tests / 停止の実行（テスト用に差し替え可）
 * @throws {Error} When an identity is invalid, the platform is unsupported, or
 *         a live target was refused / 身元が不正・非対応OS・拒否があったとき
 */
export async function terminateRuntimeIdentities(
  identities: RuntimeProcessIdentity[],
  kill: (request: KillRequest) => Promise<KillReport> = killVerified,
): Promise<void> {
  for (const identity of identities) {
    if (!Number.isInteger(identity.pid) || identity.pid <= 0 || !/^\d+$/.test(identity.birth)) {
      throw new Error('Invalid stop identity');
    }
  }
  if (identities.length === 0) return;
  if (process.platform !== 'win32') throw new Error('Handle-based runtime termination unavailable');
  const report = await kill({
    targets: identities.map((identity) => ({
      pid: identity.pid,
      birth: identity.birth,
      exe: identity.exe,
      cmd: identity.command,
      spec: 'runtime',
    })),
    source: 'runtime-smoke',
    reason: 'stop the app under test',
    timeoutMs: 10_000,
    unverifiedAs: 'unresolved',
  });
  // A disappearing child must not prevent stopping its siblings; a fresh
  // snapshot decides success. Only a refusal of a live target is an error.
  const failures = report.targets.filter(
    (t) => t.result === 'refused' || t.result === 'unresolved',
  );
  if (failures.length > 0) {
    throw new Error(failures.map((f) => `pid ${f.pid}: ${f.why ?? 'refused'}`).join('; '));
  }
}

export interface RuntimeStopDependencies {
  snapshot(): Promise<RuntimeProcessSnapshot>;
  terminate(identity: RuntimeProcessIdentity): Promise<void>;
  terminateMany?(identities: RuntimeProcessIdentity[]): Promise<void>;
  wait(): Promise<void>;
  now(): number;
}
const defaults: RuntimeStopDependencies = {
  snapshot: readRuntimeProcessSnapshot,
  terminate: (identity) => terminateRuntimeIdentities([identity]),
  terminateMany: terminateRuntimeIdentities,
  wait: () => new Promise((resolve) => setTimeout(resolve, 250)),
  now: Date.now,
};

export async function stopRuntimeProcesses(
  recorded: RuntimeProcessIdentity[],
  persistOwnership: (identities: RuntimeProcessIdentity[]) => Promise<void>,
  timeoutMs = 20_000,
  deps: RuntimeStopDependencies = defaults,
): Promise<{ stopped: boolean; identities: RuntimeProcessIdentity[]; reason?: string }> {
  let identities = recorded;
  let signalError: string | undefined;
  let persistenceError: string | undefined;
  const audited = new Set<number>();
  const deadline = deps.now() + timeoutMs;
  try {
    while (true) {
      const snapshot = await deps.snapshot();
      const byPid = new Map(snapshot.processes.map((row) => [row.pid, row]));
      let unresolved: string | undefined;
      for (const identity of identities) {
        const row = byPid.get(identity.pid);
        const why = row && runtimeExecutableMismatch(identity, row);
        if (!row || !why) continue;
        unresolved ??= `pid ${row.pid}: ${why}`;
        if (!audited.has(row.pid)) {
          audited.add(row.pid);
          auditRuntimeIdentityMismatch(row, why);
        }
      }
      identities = extendOwnedRuntimeTree(identities, snapshot.processes);
      const inspection = inspectOwnedRuntimeTree(
        identities,
        snapshot.processes,
        snapshot.protectedPids,
      );
      if (!inspection.safe) return { stopped: false, identities, reason: inspection.reason };
      if (inspection.alive.length === 0)
        return unresolved
          ? { stopped: false, identities, reason: unresolved }
          : { stopped: true, identities, reason: persistenceError };
      if (signalError) return { stopped: false, identities, reason: signalError };
      if (deps.now() >= deadline)
        return { stopped: false, identities, reason: 'exit-not-confirmed' };
      // Remember newly captured descendants before the parent links disappear.
      // Recording failure must not prevent an explicitly requested stop of
      // positively identified processes. The caller retains its exclusion
      // until durable removal succeeds, even after all processes are gone.
      try {
        await persistOwnership(identities);
      } catch (error) {
        persistenceError = String(error);
      }
      // Production sends the entire captured tree through one helper so shell
      // startup and listener queries cannot exhaust the budget between children.
      if (deps.terminateMany) {
        try {
          await deps.terminateMany(inspection.alive);
        } catch (error) {
          signalError = String(error);
        }
      } else {
        for (const identity of inspection.alive) {
          if (deps.now() >= deadline) break;
          try {
            await deps.terminate(identity);
          } catch (error) {
            signalError = String(error);
          }
        }
      }
      await deps.wait();
    }
  } catch (error) {
    return { stopped: false, identities, reason: String(error) };
  }
}
