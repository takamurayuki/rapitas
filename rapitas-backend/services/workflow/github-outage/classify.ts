/**
 * github-outage/classify
 *
 * The one place that decides whether GitHub is in an outage (status page), suspected of one
 * (status page fine, but runs are stuck or missing), or fine (task 1731). Pure: no I/O, no clock.
 * Not responsible for reading the status page or gh — see sources.ts — nor for acting on the
 * verdict — see gate.ts.
 */

const MIN = 60_000;

/** A required run queued with no job this long reads as a stuck runner queue. */
export const QUEUED_STUCK_MS = 20 * MIN;
/** A head with no run at all this long after it was first seen reads as lost webhooks. */
export const NO_RUN_MS = 20 * MIN;
/** Ticks of `none` in a row before an episode counts as recovered (status page jitter). */
export const RECOVERY_NONE_STREAK = 2;
/** An episode longer than this notifies the supervisor and the user once (user decision). */
export const NOTICE_AFTER_MS = 12 * 60 * MIN;
/** Probe one PR at most this often, and at most this many PRs per tick. */
export const PROBE_INTERVAL_MS = 5 * MIN;
export const MAX_PROBES_PER_TICK = 10;
/** Status page fetch timeout and cache life — the watcher tick must stay short (isMerging). */
export const STATUS_TIMEOUT_MS = 5_000;
export const STATUS_CACHE_MS = 60_000;
/** Re-kicks per PR per episode while only suspected; past this the PR stops counting. */
export const MAX_NUDGES_PER_PR = 2;
/** Gap between two re-kicks of the same PR (matches the symptom threshold). */
export const NUDGE_GAP_MS = 20 * MIN;
/** The post-recovery re-check gives up after this long — same as the CI timeout. */
export const RECHECK_MAX_MS = 90 * MIN;
/** Runs created this long before the detected start still count as outage-affected. */
export const OUTAGE_WINDOW_MARGIN_MS = 20 * MIN;
/** Stops and bounces this long before the start are listed in the recovery notice. */
export const PRIOR_LOOKBACK_MS = 30 * MIN;
/** gh attempts per re-check action before the action is given up. */
export const MAX_GH_ATTEMPTS = 3;

/** Status page components whose degradation affects CI, merges and the watcher's own reads. */
export const RELEVANT_COMPONENTS = [
  'Actions',
  'Webhooks',
  'Pull Requests',
  'Git Operations',
  'API Requests',
];
// NOTE: only for incidents that list no components (the status page sometimes posts the
// incident before attaching them, as on 2026-12-02 "Incident with Webhooks and Actions").
const RELEVANT_INCIDENT_NAME = /actions|webhook|pull request|git operation|api request/i;

/** The parts of githubstatus.com/api/v2/summary.json this module reads. */
export interface StatusSummary {
  components?: { name: string; status: string }[];
  /** summary.json lists unresolved incidents only. */
  incidents?: { name: string; status?: string; components?: { name: string }[] }[];
}

export type StatusVerdict =
  | { kind: 'outage'; reasons: string[] }
  | { kind: 'ok' }
  | { kind: 'unreadable' };

/** One workflow run on a PR head, newest first in a list. */
export interface RunInfo {
  databaseId: number;
  status: string;
  conclusion: string | null;
  createdAt: string;
  attempt?: number;
  /** Jobs the run has; null = not read or the read failed. */
  jobCount?: number | null;
}

/** What one probe of a PR saw. */
export interface PrProbe {
  headSha: string;
  headRef: string;
  baseRef: string;
  /** Repository URL (the PR URL before `/pull/`) — the unit a suspicion applies to. */
  repo: string;
  mergeStateStatus: string | null;
  /** The head commit message carries a skip-CI marker. */
  skipCi: boolean;
  /** Required workflow files that exist in the repository. */
  requiredFiles: string[];
  /** Runs on the head per required file; null = the read failed. */
  requiredRuns: Record<string, RunInfo[] | null>;
  /** Runs of ANY workflow on the head; null = the read failed. */
  anyRunCount: number | null;
}

/** What the gate remembers about a PR between probes. */
export interface SymptomMemory {
  /** When this head SHA was first seen (stands in for the push time). */
  headFirstSeenAt: number;
  /** Some head of this PR, or another PR on the same repo and base, has had a run. */
  hasRunHistory: boolean;
  excluded?: 'nudge_cap';
}

export type Symptom =
  | { kind: 'queued_stuck'; runId: number; file: string }
  | { kind: 'no_runs' }
  | { kind: 'excluded'; reason: 'conflict' | 'skip_ci' | 'no_ci' | 'no_history' | 'nudge_cap' }
  | { kind: 'unknown' }
  | { kind: 'none' };

export type OutageKind = 'outage' | 'suspected' | 'none';

/** States in which a run waits for a runner. */
export const QUEUED_STATES = ['queued', 'waiting', 'pending', 'requested'];

/**
 * Classify the status page summary.
 *
 * @param summary - Parsed summary.json, or null when it could not be read / 取得した summary（読めなければ null）
 * @returns outage with reasons, ok, or unreadable / 判定
 */
export function classifyStatus(summary: StatusSummary | null): StatusVerdict {
  if (!summary || !Array.isArray(summary.components)) return { kind: 'unreadable' };
  const reasons: string[] = [];
  for (const c of summary.components) {
    if (RELEVANT_COMPONENTS.includes(c.name) && c.status !== 'operational') {
      reasons.push(`${c.name}: ${c.status}`);
    }
  }
  for (const i of summary.incidents ?? []) {
    const names = (i.components ?? []).map((c) => c.name);
    const relevant =
      names.length > 0
        ? names.some((n) => RELEVANT_COMPONENTS.includes(n))
        : RELEVANT_INCIDENT_NAME.test(i.name);
    if (relevant) reasons.push(`incident: ${i.name}`);
  }
  return reasons.length > 0 ? { kind: 'outage', reasons } : { kind: 'ok' };
}

/**
 * Classify one PR's symptom. A failed read is `unknown`, never a symptom.
 *
 * @param probe - What the probe saw, or null when it failed / 調査結果（失敗は null）
 * @param now - Epoch ms / 現在時刻
 * @param memory - What the gate remembers about the PR / PR の記録
 * @returns The symptom / 症状
 */
export function classifySymptom(
  probe: PrProbe | null,
  now: number,
  memory: SymptomMemory,
): Symptom {
  if (!probe) return { kind: 'unknown' };
  if (memory.excluded) return { kind: 'excluded', reason: memory.excluded };
  // GitHub starts no pull_request workflow while the PR conflicts.
  if (probe.mergeStateStatus === 'DIRTY') return { kind: 'excluded', reason: 'conflict' };
  if (probe.requiredFiles.length === 0) return { kind: 'excluded', reason: 'no_ci' };

  let unknown = false;
  for (const file of probe.requiredFiles) {
    const runs = probe.requiredRuns[file];
    if (runs == null) {
      unknown = true;
      continue;
    }
    const newest = runs[0];
    if (!newest || !QUEUED_STATES.includes(newest.status)) continue;
    if (newest.jobCount == null) {
      unknown = true;
      continue;
    }
    const age = now - Date.parse(newest.createdAt);
    if (newest.jobCount === 0 && age >= QUEUED_STUCK_MS) {
      return { kind: 'queued_stuck', runId: newest.databaseId, file };
    }
  }

  if (probe.anyRunCount == null) return { kind: 'unknown' };
  if (probe.anyRunCount === 0) {
    if (probe.skipCi) return { kind: 'excluded', reason: 'skip_ci' };
    // e.g. test-lint.yml runs only for PRs into master/main/develop: a PR on a theme branch never
    // gets a run, and that is not an outage.
    if (!memory.hasRunHistory) return { kind: 'excluded', reason: 'no_history' };
    if (now - memory.headFirstSeenAt >= NO_RUN_MS) return { kind: 'no_runs' };
  }
  return unknown ? { kind: 'unknown' } : { kind: 'none' };
}

/** Whether a symptom counts toward a suspicion. */
export function isSymptomatic(s: Symptom): boolean {
  return s.kind === 'queued_stuck' || s.kind === 'no_runs';
}

/**
 * Combine the status page verdict with the PR symptoms. An unreadable status page is never an
 * outage, whatever the symptoms say (task 1731: behave as before when it cannot be read).
 *
 * @param status - Status page verdict / 状態ページの判定
 * @param symptoms - Symptoms of the probed PRs / 調べた PR の症状
 * @returns The combined kind and its reasons / 合成した判定と理由
 */
export function combineVerdict(
  status: StatusVerdict,
  symptoms: Symptom[],
): { kind: OutageKind; reasons: string[] } {
  if (status.kind === 'unreadable') return { kind: 'none', reasons: [] };
  if (status.kind === 'outage') return { kind: 'outage', reasons: status.reasons };
  const seen = symptoms.filter(isSymptomatic);
  if (seen.length === 0) return { kind: 'none', reasons: [] };
  return {
    kind: 'suspected',
    reasons: seen.map((s) =>
      s.kind === 'queued_stuck'
        ? `${s.file} run ${s.runId} queued with no job`
        : 'no run on the head',
    ),
  };
}
