/** Per-run command evidence; async-local storage prevents overlapping jobs mixing results. */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { currentCheckName } from './check-timing';

export interface CommandEvidence {
  command: string;
  cwd: string;
  exitCode: number | null;
  signal: string | null;
  status: 'running' | 'exited' | 'spawn_failed';
  error?: string;
  /** Check that ran it; absent outside a timed check and on older records. */
  check?: string;
  /** Set where a time limit cut it off. Exit code and signal differ by platform. */
  timedOut?: true;
}

const evidenceScope = new AsyncLocalStorage<CommandEvidence[]>();
const recordsByChild = new WeakMap<ChildProcess, CommandEvidence>();

const checkField = (): Pick<CommandEvidence, 'check'> => {
  const check = currentCheckName();
  return check ? { check } : {};
};

export function withCommandEvidence<T>(
  records: CommandEvidence[],
  run: () => Promise<T>,
): Promise<T> {
  return evidenceScope.run(records, run);
}

/** Observe actual process events, never infer a process exit code from gate success. */
export function observeCommand(command: string, options: SpawnOptions, child: ChildProcess): void {
  const records = evidenceScope.getStore();
  if (!records) return;
  const record: CommandEvidence = {
    command,
    cwd: String(options.cwd ?? process.cwd()),
    exitCode: null,
    signal: null,
    status: 'running',
    ...checkField(),
  };
  records.push(record);
  recordsByChild.set(child, record);
  child.once('error', (error) => {
    record.status = 'spawn_failed';
    record.error = error.message;
  });
  child.once('close', (code, signal) => {
    if (record.status === 'spawn_failed') return;
    record.status = 'exited';
    record.exitCode = code;
    record.signal = signal;
  });
}

/**
 * Mark an observed command as cut off by its time limit.
 *
 * @param child - The observed child. / 観測した子プロセス
 */
export function markCommandTimedOut(child: ChildProcess): void {
  const record = recordsByChild.get(child);
  if (record) record.timedOut = true;
}

/**
 * Record a wait that is not a child command (app readiness, page load) and ran out
 * of time. No-op outside a verification run.
 *
 * @param label - What was waited for. / 待った対象
 */
export function recordTimedOutWait(label: string): void {
  evidenceScope.getStore()?.push({
    command: label,
    cwd: process.cwd(),
    exitCode: null,
    signal: null,
    status: 'exited',
    ...checkField(),
    timedOut: true,
  });
}
