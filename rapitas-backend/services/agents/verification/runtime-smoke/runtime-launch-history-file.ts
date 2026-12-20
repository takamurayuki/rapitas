/**
 * runtime-smoke/runtime-launch-history-file
 *
 * File access for the launch history: record shape, paths, serialized atomic
 * writes, and merging the file a previous version left behind. Not responsible
 * for which records to add or trim.
 */
import { dirname, join } from 'path';
import { randomUUID } from 'crypto';
import type { RuntimeProcessSnapshot } from './runtime-process-snapshot';
import { createLogger } from '../../../../config/logger';

const log = createLogger('runtime-smoke:launch-history');

export interface LaunchRecord {
  /** `process:<pid>:<birth>` or `lock:<path>`; unique within the file. */
  key: string;
  kind: 'process' | 'lock';
  /** Normalized worktree path the record belongs to. */
  workdir: string;
  pid: number;
  birth: string;
  exe?: string;
  /** `root` = spawned by the launch itself; `observed` = a descendant/listener seen alive. */
  role: 'root' | 'observed' | 'lock';
  command: string;
  /** Arguments split at record time; null = unparsable, never matches. */
  argv: string[] | null;
  /** Lock file path (kind `lock` only). */
  lockPath?: string;
  /** 起動設定から得た固定ポート。停止候補を作る根拠には使用しない。 */
  fixedPorts?: number[];
  recordedAt: string;
}

export interface LaunchHistoryDependencies {
  read(path: string): Promise<string>;
  mkdir(path: string): Promise<void>;
  write(path: string, content: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
  snapshot(): Promise<RuntimeProcessSnapshot>;
  now(): number;
}

function isLaunchRecord(value: unknown): value is LaunchRecord {
  if (!value || typeof value !== 'object') return false;
  const v = value as LaunchRecord;
  return (
    typeof v.key === 'string' &&
    v.key.length > 0 &&
    (v.kind === 'process' || v.kind === 'lock') &&
    typeof v.workdir === 'string' &&
    Number.isInteger(v.pid) &&
    v.pid > 0 &&
    typeof v.birth === 'string' &&
    /^\d+$/.test(v.birth) &&
    (v.exe === undefined || (v.kind === 'process' && typeof v.exe === 'string')) &&
    ['root', 'observed', 'lock'].includes(v.role) &&
    (v.kind === 'lock' ? v.role === 'lock' : v.role !== 'lock') &&
    typeof v.command === 'string' &&
    (v.argv === null || (Array.isArray(v.argv) && v.argv.every((a) => typeof a === 'string'))) &&
    typeof v.recordedAt === 'string' &&
    Number.isFinite(Date.parse(v.recordedAt)) &&
    (v.fixedPorts === undefined ||
      (Array.isArray(v.fixedPorts) &&
        v.fixedPorts.every((port) => Number.isInteger(port) && port > 0 && port <= 65535))) &&
    (v.kind !== 'lock' || (typeof v.lockPath === 'string' && v.lockPath.length > 0))
  );
}

/**
 * File that holds a worktree's launch history.
 *
 * NOTE: Not `.json`: a generated project's `prettier --check .` reads every
 * JSON file in its worktree and failed on this one (task 2042, 2026-12-19).
 *
 * @param workdir - Worktree root / worktree ルート
 * @returns Absolute history path / 履歴ファイルのパス
 */
export function launchHistoryPath(workdir: string): string {
  return join(workdir, '.agent-pids', 'runtime-launch-history.dat');
}

/**
 * Name used before the history became `.dat`; still evidence until merged.
 *
 * @param workdir - Worktree root / worktree ルート
 * @returns Absolute legacy path / 旧履歴ファイルのパス
 */
export function legacyLaunchHistoryPath(workdir: string): string {
  return join(workdir, '.agent-pids', 'runtime-launch-history.json');
}

/** Per-file write chain: updates are applied in order, each as temp file + rename. */
const chains = new Map<string, Promise<unknown>>();

function parseEntries(raw: string): LaunchRecord[] {
  const value = JSON.parse(raw);
  if (
    value?.version !== 1 ||
    !Array.isArray(value.entries) ||
    !value.entries.every(isLaunchRecord)
  ) {
    throw new Error('Invalid runtime launch history');
  }
  return value.entries;
}

/** File text, or null when there is no such file. Other read errors are thrown. */
async function readText(path: string, deps: LaunchHistoryDependencies): Promise<string | null> {
  try {
    return await deps.read(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Read the current history file.
 *
 * @param path - History path / 履歴ファイルのパス
 * @param deps - File operations / ファイル操作
 * @returns Its records; empty when the file is missing / 記録（無ければ空）
 * @throws {Error} When the file is unreadable or invalid. / 読めないか壊れている場合
 */
export async function readAll(
  path: string,
  deps: LaunchHistoryDependencies,
): Promise<LaunchRecord[]> {
  const raw = await readText(path, deps);
  return raw === null ? [] : parseEntries(raw);
}

/**
 * Records a rewrite may safely replace. A corrupt file carried no usable
 * evidence and yields none; an unreadable one may hold some, so it throws.
 */
async function readReplaceable(
  path: string,
  deps: LaunchHistoryDependencies,
): Promise<LaunchRecord[]> {
  const raw = await readText(path, deps);
  if (raw === null) return [];
  try {
    return parseEntries(raw);
  } catch (error) {
    log.warn({ err: error, path }, '[launch-history] corrupt file is replaced');
    return [];
  }
}

/** Contents of the legacy file, and whether it may be deleted once merged. */
export interface LegacyHistory {
  entries: LaunchRecord[];
  /** False when missing, or unreadable (unknown contents are never deleted). */
  removable: boolean;
}

/**
 * Read the legacy history file. Never throws.
 *
 * @param path - Legacy history path / 旧履歴ファイルのパス
 * @param deps - File operations / ファイル操作
 * @returns Records and removability; a corrupt file yields none but is removable / 記録と削除可否
 */
export async function readLegacy(
  path: string,
  deps: LaunchHistoryDependencies,
): Promise<LegacyHistory> {
  let raw: string;
  try {
    raw = await deps.read(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn({ err: error, path }, '[launch-history] legacy file unreadable — kept');
    }
    return { entries: [], removable: false };
  }
  try {
    return { entries: parseEntries(raw), removable: true };
  } catch (error) {
    log.warn({ err: error, path }, '[launch-history] corrupt legacy file carries no evidence');
    return { entries: [], removable: true };
  }
}

/**
 * Combine legacy and current records, oldest first so trimming keeps the newest.
 *
 * @param legacy - Records from the previous file name / 旧ファイルの記録
 * @param current - Records from the current file / 新ファイルの記録
 * @returns One record per key; current wins, a spawned root stays a root / key ごとに1件
 */
export function mergeHistories(legacy: LaunchRecord[], current: LaunchRecord[]): LaunchRecord[] {
  if (legacy.length === 0) return current;
  const byKey = new Map(legacy.map((r) => [r.key, r]));
  for (const r of current) {
    byKey.set(r.key, byKey.get(r.key)?.role === 'root' ? { ...r, role: 'root' } : r);
  }
  return [...byKey.values()].sort((a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt));
}

/**
 * Rewrite a worktree's history, folding in the legacy file. The legacy file is
 * removed only after the new one is in place. Nothing is written or removed
 * while the current file cannot be read.
 *
 * @param workdir - Worktree root / worktree ルート
 * @param change - Produces the records to store / 保存する記録を作る
 * @param deps - File operations / ファイル操作
 * @throws {Error} When the current file cannot be read or the new one written. / 読めないか書けない場合
 */
export function updateAll(
  workdir: string,
  change: (entries: LaunchRecord[]) => Promise<LaunchRecord[]>,
  deps: LaunchHistoryDependencies,
): Promise<void> {
  const path = launchHistoryPath(workdir);
  const operation = (chains.get(path) ?? Promise.resolve()).then(async () => {
    const legacyPath = legacyLaunchHistoryPath(workdir);
    // NOTE: Legacy first: another process moving it in between must not hide it.
    const legacy = await readLegacy(legacyPath, deps);
    const current = await readReplaceable(path, deps);
    await deps.mkdir(dirname(path));
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      const entries = await change(mergeHistories(legacy.entries, current));
      await deps.write(temp, JSON.stringify({ version: 1, entries }));
      await deps.rename(temp, path);
    } finally {
      await deps.unlink(temp).catch(() => {});
    }
    if (!legacy.removable) return;
    await deps.unlink(legacyPath).catch((error) => {
      log.warn({ err: error, legacyPath }, '[launch-history] legacy file not removed');
    });
  });
  chains.set(
    path,
    operation.catch(() => {}),
  );
  return operation;
}
