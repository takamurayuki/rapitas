/**
 * Type declarations for persistent-reader.cjs (the long-lived PowerShell
 * process-table reader shared by the backend's asynchronous reads).
 */
import type { ChildProcess } from 'child_process';

/** What the reader is asked to read. */
export interface ReaderRequest {
  kind: 'table' | 'resource' | 'cpu';
  pids?: number[];
  withPort?: boolean;
  port?: number;
}

/** The one-shot script's output, from the reader or from the fallback. */
export interface ReaderOutput {
  body: string;
  /** The reader's pid, or the one-shot child's. */
  pid?: number;
  via: 'reader' | 'legacy';
}

/** Timing knobs (tests). */
export interface ReaderConfig {
  maxReaderWaitMs?: number;
  /** Timeouts in a row (no answer between) before a slow reader is killed. */
  timeoutsToKill?: number;
  recycleAfter?: number;
  recycleAfterMs?: number;
  failuresToHold?: number;
  holdMs?: number;
  /** A reader that has not answered yet is not counted as slow for this long. */
  startupGraceMs?: number;
  /** Identical full-table reads arriving within this window share one read. */
  coalesceMs?: number;
  now?: () => number;
}

export function bindChildProcess(
  impl: { spawn?: unknown; spawnSync?: unknown; execFile?: unknown } | null,
): void;
export function enableByDefault(): void;
export function setPersistentReaderEnabled(value: boolean | null): void;
export function isPersistentReaderEnabled(): boolean;
export function configurePersistentReader(opts?: ReaderConfig): void;
export interface ReaderStats {
  spawns: number;
  staleDropped: number;
  legacyCalls: number;
  timeouts: number;
  timeoutKills: number;
  oneShotTimeouts: number;
  coalesced: number;
  syncFull: number;
  syncPid: number;
}
export function getReaderStats(): ReaderStats;
export function getCoalesceMs(): number;
export function spawnReaderChild(ownerPid: number): ChildProcess;
export function readWithReader(
  request: ReaderRequest,
  legacy: (remainingMs: number) => Promise<{ body: string; pid?: number }>,
  timeoutMs: number,
  opts?: { identity?: boolean },
): Promise<ReaderOutput>;
export function shutdownPersistentReader(): void;
export function resetPersistentReader(): void;
