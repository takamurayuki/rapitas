/**
 * Type declarations for verified-kill.cjs, used by the backend's TypeScript.
 */

export type BackendPolicy = 'protect' | 'allow-verified-own-backend';
export declare const BACKEND_STOP_SOURCES: readonly string[];
export declare const ALLOW_OWN_BACKEND: 'allow-verified-own-backend';

/** 停止には記録時点の起動時刻と実行ファイル名が必要。 */
export interface ProcessIdentity {
  pid: number;
  /** Exact birth (UTC ticks, multiple of 10). */
  birth?: string;
  /** Executable name (basename, case-insensitive, `.exe` optional). */
  exe?: string;
  /** Exact command line. */
  cmd?: string;
  /** Label kept in the audit (`target`, `known`, `sweep`, ...). */
  spec?: string;
}

/** One row of the OS process table. */
export interface ProcessRow {
  pid: number;
  ppid: number;
  birth: string;
  exe: string;
  cmd: string;
}

export interface ProcessTable {
  rows: ProcessRow[];
  portOwners: number[];
  portOwnersKnown?: boolean;
}

/** `observed`: an agent command's target, resolved but not killed by rapitas. */
export type KillResult =
  | 'killed'
  | 'killed-by-handle'
  | 'refused'
  | 'gone'
  | 'unresolved'
  | 'pending'
  | 'observed';

/** One step of the caller's ancestor walk: `from`'s ppid points at `to`. */
export interface AncestorLink {
  from: number;
  to: number;
  fromBirthKnown: boolean;
  /** False also when `to` has no row. */
  toBirthKnown: boolean;
  /** Null when either birth is unknown. */
  inOrder: boolean | null;
  /** Whether the caller's spawn record knew `to`. */
  spawned: boolean;
}

/** Why a pid was `protected-pid`; `path` leads from the caller to it. */
export type ProtectionOrigin =
  | { source: 'extra' | 'self' }
  | { source: 'ancestor'; path: AncestorLink[] };

export interface KillOutcome {
  spec: string;
  pid: number;
  name: string;
  birth: string;
  result: KillResult;
  why?: string;
  protection?: ProtectionOrigin;
}

export interface KillRequest {
  targets: ProcessIdentity[];
  tree?: boolean;
  source?: string;
  reason?: string;
  kind?: 'self' | 'agent-command';
  command?: string;
  role?: string;
  selfPid?: number;
  sparePids?: Iterable<number>;
  protectedPids?: Iterable<number>;
  /**
   * Default 'protect': the backend lineage and the 3001 listener are never
   * killed. 'allow-verified-own-backend' only takes effect for
   * BACKEND_STOP_SOURCES; elsewhere it is downgraded and audited.
   */
  backendPolicy?: BackendPolicy;
  /** Strict callers record "could not verify" as unresolved instead of refused. */
  unverifiedAs?: 'refused' | 'unresolved';
  /** 起動時刻を厳密に比較する。既定では PID ファイル由来の停止に適用する。 */
  strictBirth?: boolean;
  requirePortOwners?: boolean;
  deadlineMs?: number;
  timeoutMs?: number;
  table?: ProcessTable;
  dataDir?: string;
}

export interface KillReport {
  killed: number[];
  targets: KillOutcome[];
}

interface KillExecutionOptions {
  strictBirth: boolean;
  requirePortOwners: boolean;
  recheckPortPerTarget: boolean;
  unresolvedIdentity: boolean;
}

export interface KillDeps {
  readTableSync?: (opts: {
    pids?: number[];
    withPort?: boolean;
    timeoutMs?: number;
  }) => ProcessTable;
  readTable?: (opts: {
    pids?: number[];
    withPort?: boolean;
    timeoutMs?: number;
  }) => Promise<ProcessTable>;
  executeSync?: (
    targets: Array<{ pid: number; birth: string; exe: string }>,
    timeoutMs: number,
    opts: KillExecutionOptions,
  ) => Array<{ pid: number; result: KillResult; why?: string }>;
  execute?: (
    targets: Array<{ pid: number; birth: string; exe: string }>,
    timeoutMs: number,
    opts: KillExecutionOptions,
  ) => Promise<Array<{ pid: number; result: KillResult; why?: string }>>;
  audit?: (entry: KillAuditEntry, opts: { dataDir?: string }) => unknown;
  warn?: (msg: string, detail: unknown) => void;
  now?: () => number;
}

export interface KillAuditEntry {
  ts: string;
  kind: 'self' | 'agent-command';
  source: string;
  reason: string;
  command: string;
  backendPolicy?: BackendPolicy;
  backendPolicyWhy?: string;
  targets: Array<Partial<KillOutcome> & { pid?: number; result: KillResult }>;
  host: { pid: number; role: string };
}

export interface OwnerIdentity {
  pid: number;
  birth: string;
  exe?: string;
}

export interface OwnerWatchHandle {
  tick(): Promise<void>;
  stop(): void;
  misses(): number;
}

export const SPAWN_WINDOW_BEFORE_MS: number;
export const SPAWN_WINDOW_AFTER_MS: number;
export const OWNER_ENV: string;
export const OWNER_WATCH_INTERVAL_MS: number;

export declare const ALWAYS_PROTECTED_NAMES: ReadonlySet<string>;
export function normExe(exe: string | undefined): string;
export function identityMismatch(
  id: ProcessIdentity,
  row: ProcessRow,
  strictBirth?: boolean,
): string | null;
export function decideKillTargets(
  request: KillRequest,
  rows: ProcessRow[] | null,
  protectedPids?: Set<number>,
  portOwners?: Iterable<number>,
): {
  kill: ProcessRow[];
  outcomes: KillOutcome[];
  backendPolicy: BackendPolicy;
  backendPolicyWhy?: string;
};
export function verifiedKillSync(request: KillRequest, deps?: KillDeps): KillReport;
export function verifiedKill(request: KillRequest, deps?: KillDeps): Promise<KillReport>;
export function listDescendants(
  rows: ProcessRow[],
  rootPid: number,
): Array<{ pid: number; birth: string; exe: string; cmd: string }>;
/** Spawn-time record of a child: `ready` carries its exact identity. */
export interface SpawnRecord {
  state: 'pending' | 'ready' | 'gone' | 'failed';
  identity: ExactIdentity | null;
  why: string | null;
}
export interface ExactIdentity {
  pid: number;
  birth: string;
  exe: string;
}
export function recordSpawnIdentity(
  child: { pid?: number } | null | undefined,
  deps?: { read?: (pid: number) => Promise<{ birth: string; exe?: string } | null> },
): Promise<ExactIdentity | null> | null;
export function recordSpawnIdentitySync(
  child: { pid?: number } | null | undefined,
  read?: (pid: number) => { birth: string; exe?: string } | null,
): ExactIdentity | null;
export function getSpawnIdentity(child: object | null | undefined): SpawnRecord | null;
export function awaitSpawnIdentity(
  child: object,
  waitMs: number,
): Promise<{ identity: ExactIdentity | null; why: string | null }>;
export function spawnIdentity(childOrPid: object | number): ExactIdentity | null;
export function spawnRecordForPid(
  pid: number,
): (SpawnRecord & { promise: Promise<ExactIdentity | null> | null }) | null;
export const READ_ASYNC_TIMEOUT_MS: number;
export const READ_BATCH_MS: number;
export function readIdentityBatched(
  pid: number,
  deps?: { readTable?: KillDeps['readTable'] },
): Promise<ExactIdentity | null>;
export function birthsMatch(a: string, b: string): boolean;
export function sameProcess(
  owner: { birth: string; exe?: string },
  current: { birth: string; exe?: string },
): boolean;
export function bindChildProcess(impl: { spawnSync?: unknown; execFile?: unknown } | null): void;
export function readIdentity(pid: number): Promise<ExactIdentity | null>;
export function readIdentitySync(pid: number): ProcessRow | null;
export function readTableSync(opts?: {
  pids?: number[];
  withPort?: boolean;
  timeoutMs?: number;
}): ProcessTable;
export function readTable(opts?: {
  pids?: number[];
  withPort?: boolean;
  timeoutMs?: number;
}): Promise<ProcessTable>;
export function knownPortOwners(table?: ProcessTable | null): table is ProcessTable;
export function msToTicks(ms: number): string;
export function ticksToMs(birth: string): number;
export function redactSecrets(text: string): string;
export function appendKillAudit(
  entry: KillAuditEntry,
  opts?: { dataDir?: string; now?: number },
): string | null;
export function auditDir(dataDir?: string): string;
export function pruneOldAudits(dir: string, now: number): number;
export function formatOwnerToken(owner: OwnerIdentity): string;
export function parseOwnerToken(raw: string | undefined): OwnerIdentity | null;
export function takeOwnerFromEnv(env?: Record<string, string | undefined>): OwnerIdentity | null;
export function buildOwnedEnv(
  base: Record<string, string | undefined>,
  token: string | null,
): Record<string, string | undefined>;
/** Live ticks per process-table confirmation when an `isAlive` probe is given. */
export const IDENTITY_CHECK_EVERY: number;
/** Ask the OS whether a PID exists (signal 0), without spawning anything. */
export function probePidAlive(pid: number): boolean;
export function createOwnerWatch(opts: {
  owner: OwnerIdentity;
  readIdentity: (pid: number) => Promise<{ birth: string; exe?: string } | null>;
  onGone: (reason: string) => void | Promise<void>;
  /** Spawn-free existence probe; the table is then read only every IDENTITY_CHECK_EVERY-th live tick. */
  isAlive?: (pid: number) => boolean;
  intervalMs?: number;
  missesToGone?: number;
  schedule?: (fn: () => void, ms: number) => () => void;
}): OwnerWatchHandle;
