/**
 * github-outage/state
 *
 * The outage gate's memory, persisted to `<RAPITAS_DATA_DIR or ~/.rapitas>/github-outage-state.json`
 * so an episode, its waiting list, the per-PR re-kick counts and the once-only notice survive a
 * restart (task 1731). Also the synchronous read API every entry point uses. Not responsible for
 * deciding the verdict (classify.ts) or acting on it (gate.ts). No schema change: a JSON file.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createLogger } from '../../../config/logger';
import type { OutageKind, Symptom } from './classify';

const log = createLogger('workflow:github-outage-state');

/** One outage or suspicion, from detection to recovery. */
export interface Episode {
  id: string;
  kind: Exclude<OutageKind, 'none'>;
  startedAt: number;
  reasons: string[];
  /** Consecutive ticks that read `none`; RECOVERY_NONE_STREAK of them end the episode. */
  noneStreak: number;
  /** Repositories (URL) showing a symptom — every PR there waits while suspected. */
  suspectedRepos: string[];
  notifiedAt?: number;
}

/** Post-recovery bookkeeping for one waiting PR; reserved before each gh call. */
export interface RecheckRecord {
  /** runId → attempt seen when it was re-run. */
  rerun: Record<string, number>;
  /** Runs cancelled (stuck in the queue) and still to be re-run. */
  cancelled: number[];
  /** The head that an update-branch / empty commit was made from. */
  nudgedHead?: string;
  /** gh attempts per action key. */
  tries: Record<string, number>;
}

/** A task held by the outage gate, then re-checked after recovery. */
export interface WaitEntry {
  taskId: number;
  prNumber: number;
  cwd: string;
  repo: string | null;
  phase: 'held' | 'rechecking';
  heldAt: number;
  episodeId: string;
  kind: Exclude<OutageKind, 'none'>;
  episodeStartedAt: number;
  recoveredAt?: number;
  recheck?: RecheckRecord;
}

/** What the gate remembers about one PR between probes. */
export interface PrMemory {
  taskId: number;
  prNumber: number;
  cwd: string;
  repo: string | null;
  baseRef: string | null;
  headSha: string | null;
  headFirstSeenAt: number;
  hasRunHistory: boolean;
  lastProbeAt: number;
  symptom: Symptom;
  nudges: number;
  lastNudgeAt: number;
  /** 確かめ直し完了後の待ち時計。候補を再取得しても巻き戻さない。 */
  waitSince?: number;
  excluded?: 'nudge_cap';
  /** A stuck run this gate cancelled while suspected; re-run on a later tick. */
  pendingRerun?: number;
}

/** One publication wait as shown to the user. */
export interface PublishWaitDisplay {
  taskId: number;
  stage: 'verify' | 'ci_repair';
  since: number;
}

export interface CandidateRef {
  taskId: number;
  prNumber: number;
  cwd: string;
}

export interface OutageState {
  /** Tasks whose publication waits (task 1732). Display only — the DB record decides. */
  publishWaits: Record<string, PublishWaitDisplay>;
  episode: Episode | null;
  waiting: Record<string, WaitEntry>;
  prs: Record<string, PrMemory>;
  lastCandidates: CandidateRef[];
  /** `${repo}|${base}` pairs on which some PR has had a run. */
  baseHistory: string[];
  /** `${taskId}:${episodeId}` already logged as held (one cycle-log line each). */
  heldLogged: string[];
  /** 復旧時の通知が失敗しても、次の周回・再起動で再試行する。 */
  pendingRecoveryNotices: Episode[];
}

const emptyState = (): OutageState => ({
  publishWaits: {},
  episode: null,
  waiting: {},
  prs: {},
  lastCandidates: [],
  baseHistory: [],
  heldLogged: [],
  pendingRecoveryNotices: [],
});

let memory: OutageState | null = null;

/** Where the state lives; null = memory only (tests without RAPITAS_DATA_DIR). */
function statePath(): string | null {
  const dir = process.env.RAPITAS_DATA_DIR?.trim();
  if (dir) return join(dir, 'github-outage-state.json');
  if (process.env.NODE_ENV === 'test') return null;
  return join(homedir(), '.rapitas', 'github-outage-state.json');
}

/**
 * The in-memory state, loaded from disk on first use. A corrupt file starts empty (logged).
 *
 * @returns The live state object / 現在の状態
 */
export function getOutageState(): OutageState {
  if (memory) return memory;
  const file = statePath();
  memory = emptyState();
  if (file && existsSync(file)) {
    try {
      memory = { ...emptyState(), ...(JSON.parse(readFileSync(file, 'utf8')) as OutageState) };
    } catch (err) {
      log.warn({ err, file }, '[github-outage] State file unreadable — starting empty');
    }
  }
  return memory;
}

/** Write the state through a temp file + rename, so a crash never leaves a torn file. */
export function saveOutageState(): void {
  const file = statePath();
  if (!file || !memory) return;
  try {
    mkdirSync(join(file, '..'), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(memory), 'utf8');
    renameSync(tmp, file);
  } catch (err) {
    log.warn({ err, file }, '[github-outage] State write failed');
  }
}

/** Key of a PR in `prs`. */
export const prKey = (taskId: number, prNumber: number): string => `${taskId}#${prNumber}`;

/**
 * Whether a repository is under suspicion right now.
 *
 * @param repo - Repository URL / リポジトリの URL
 * @returns True while suspected there / 疑い中なら true
 */
export function isRepoSuspected(repo: string | null | undefined): boolean {
  const ep = getOutageState().episode;
  return !!repo && ep?.kind === 'suspected' && ep.suspectedRepos.includes(repo);
}

/** The repository the gate last saw for a task, if any. */
export function repoOfTask(taskId: number): string | null {
  const s = getOutageState();
  const w = s.waiting[String(taskId)];
  if (w?.repo) return w.repo;
  return Object.values(s.prs).find((p) => p.taskId === taskId && p.repo)?.repo ?? null;
}

/**
 * Whether the outage gate holds this task now: GitHub is in an outage, the task's repository is
 * suspected, or the task is on the waiting list (held or re-checking). Synchronous: the state is
 * already in memory, refreshed by the watcher at the head of each tick.
 *
 * @param taskId - Task to check / 対象タスク
 * @returns True while held / 保留中なら true
 */
export function isGithubOutageHoldActive(taskId: number): boolean {
  const s = getOutageState();
  if (s.episode?.kind === 'outage') return true;
  if (s.waiting[String(taskId)]) return true;
  return isRepoSuspected(repoOfTask(taskId));
}

/**
 * Show a task as waiting to publish. A repeat keeps the first start time.
 *
 * @param taskId - Waiting task / 待っているタスク
 * @param stage - Which publication waits / どの公開が待つか
 */
export function setPublishWaitDisplay(taskId: number, stage: PublishWaitDisplay['stage']): void {
  const s = getOutageState();
  const since = s.publishWaits[String(taskId)]?.since ?? Date.now();
  s.publishWaits[String(taskId)] = { taskId, stage, since };
  saveOutageState();
}

/**
 * Stop showing a task as waiting to publish.
 *
 * @param taskId - Task whose wait ended / 待ちが終わったタスク
 */
export function clearPublishWaitDisplay(taskId: number): void {
  const s = getOutageState();
  if (!s.publishWaits[String(taskId)]) return;
  delete s.publishWaits[String(taskId)];
  saveOutageState();
}

/** What the supervisor and Rapi read about the current outage. */
export interface GithubOutageSnapshot {
  kind: OutageKind;
  startedAt: number | null;
  reasons: string[];
  publishWaits: PublishWaitDisplay[];
  waiting: {
    taskId: number;
    prNumber: number;
    phase: WaitEntry['phase'];
    kind: WaitEntry['kind'];
    episodeStartedAt: number;
    since: number;
  }[];
}

/**
 * A copy of the current outage state for display.
 *
 * @returns The snapshot / 表示用のスナップショット
 */
export function getGithubOutageSnapshot(): GithubOutageSnapshot {
  const s = getOutageState();
  return {
    kind: s.episode?.kind ?? 'none',
    startedAt: s.episode?.startedAt ?? null,
    reasons: [...(s.episode?.reasons ?? [])],
    publishWaits: Object.values(s.publishWaits).map((w) => ({ ...w })),
    waiting: Object.values(s.waiting).map((w) => ({
      taskId: w.taskId,
      prNumber: w.prNumber,
      phase: w.phase,
      kind: w.kind,
      episodeStartedAt: w.episodeStartedAt,
      since: w.phase === 'rechecking' ? (w.recoveredAt ?? w.heldAt) : w.heldAt,
    })),
  };
}

/**
 * Test-only: forget the in-memory state. With `reload` the next read loads the file again
 * (a restart); without it the file is ignored by being cleared first.
 *
 * @param opts.reload - Keep the file and reload it / ファイルを残して読み直す
 */
export function _resetGithubOutageStateForTests(opts: { reload?: boolean } = {}): void {
  if (!opts.reload) {
    memory = emptyState();
    saveOutageState();
  }
  memory = null;
}
