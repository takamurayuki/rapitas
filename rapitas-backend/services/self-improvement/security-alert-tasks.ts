/**
 * security-alert-tasks
 *
 * Pure rules that turn open GitHub security alerts into "fix it" task filings:
 * age limits, parsing the gh responses, grouping, the dedupe key and marker,
 * and the decision of which groups to file now.
 * Not responsible for calling gh, touching the DB or shaping the task body —
 * see security-alert-task-job.ts and security-alert-task-payload.ts.
 */

export type AlertSource = 'code-scanning' | 'dependabot';
export type Severity = 'critical' | 'high' | 'medium' | 'low';

const DAY_MS = 24 * 60 * 60 * 1000;

// NOTE: Mirrors LIMIT_DAYS in scripts/security/alert-backlog-watch.cjs (#1390).
// That script is CommonJS in a separate process and out of scope here, so the
// values are duplicated and pinned by a test instead of imported.
export const LIMIT_DAYS: Record<Severity, number> = { critical: 7, high: 7, medium: 30, low: 60 };

/** Unfinished security tasks allowed at once; keeps the shared auto-run slot from starving. */
export const MAX_OPEN_TASKS = 3;
/** Days after completion before a still-open alert may be filed once more. */
export const REISSUE_AFTER_DAYS = 14;
/** Title prefix that identifies tasks filed by this job. */
export const TITLE_PREFIX = '[Security]';

export const MARKER_PREFIX = '<!-- security-alert-key: ';
const MARKER_RE = /^<!-- security-alert-key: (\S+); generation: (\d+) -->/;
const SEVERITY_RANK: Record<Severity, number> = { critical: 3, high: 2, medium: 1, low: 0 };
const TERMINAL_STATUSES = new Set(['done', 'completed', 'cancelled']);

/** One open alert, reduced to the fields the filing rules need. */
export interface SecurityAlert {
  source: AlertSource;
  number: number;
  severity: Severity;
  createdAt: Date;
  /** Dedupe key: kind plus rule or package(+manifest), normalized. */
  key: string;
  /** Rule id or package name, sanitized for display. */
  label: string;
  /** `path:line` for code scanning, the manifest path for Dependabot. */
  location: string;
  fixVersion: string | null;
}

/** All open alerts that share one dedupe key. */
export interface AlertGroup {
  key: string;
  source: AlertSource;
  label: string;
  severity: Severity;
  oldestCreatedAt: Date;
  locations: string[];
  fixVersions: string[];
  alertNumbers: number[];
}

/** A previously filed task, read back from its description marker. */
export interface ExistingSecurityTask {
  key: string;
  generation: number;
  done: boolean;
  /** When it finished (completedAt, else updatedAt); null when unknown. */
  finishedAt: Date | null;
}

export type SkipReason =
  | 'open_task_exists'
  | 'recently_completed'
  | 'already_reissued'
  | 'open_cap_reached'
  | 'no_enabled_theme'
  | 'fixed_on_develop'
  | 'create_failed';

export type ParseResult = { ok: true; alerts: SecurityAlert[] } | { ok: false; reason: string };

/**
 * Whether an alert is past its age limit (whole days, like the watcher).
 *
 * @param alert - Alert / アラート
 * @param now - Clock / 現在時刻
 * @returns True when older than the limit of its severity / 期限超過なら true
 */
export function isOverdue(alert: SecurityAlert, now: Date): boolean {
  const ageDays = Math.floor((now.getTime() - alert.createdAt.getTime()) / DAY_MS);
  return ageDays > LIMIT_DAYS[alert.severity];
}

/**
 * Groups alerts by dedupe key — one task per rule / per package and manifest.
 *
 * @param alerts - Open alerts / 開いているアラート
 * @returns Groups in first-seen order / グループ
 */
export function groupAlerts(alerts: SecurityAlert[]): AlertGroup[] {
  const map = new Map<string, AlertGroup>();
  for (const a of alerts) {
    const g = map.get(a.key);
    if (!g) {
      map.set(a.key, {
        key: a.key,
        source: a.source,
        label: a.label,
        severity: a.severity,
        oldestCreatedAt: a.createdAt,
        locations: [a.location],
        fixVersions: a.fixVersion ? [a.fixVersion] : [],
        alertNumbers: [a.number],
      });
      continue;
    }
    if (SEVERITY_RANK[a.severity] > SEVERITY_RANK[g.severity]) g.severity = a.severity;
    if (a.createdAt < g.oldestCreatedAt) g.oldestCreatedAt = a.createdAt;
    if (!g.locations.includes(a.location)) g.locations.push(a.location);
    if (a.fixVersion && !g.fixVersions.includes(a.fixVersion)) g.fixVersions.push(a.fixVersion);
    g.alertNumbers.push(a.number);
  }
  for (const g of map.values()) g.fixVersions.sort();
  return [...map.values()];
}

/**
 * Builds the first description line that carries the dedupe key.
 *
 * @param key - Dedupe key / 鍵
 * @param generation - 1 for the first filing, 2 for the single reissue / 世代
 * @returns The marker line / マーカー行
 */
export function formatMarker(key: string, generation: number): string {
  return `${MARKER_PREFIX}${key}; generation: ${generation} -->`;
}

/**
 * Reads the marker back from a task description.
 *
 * @param description - Task description / タスク説明
 * @returns Key and generation, or null when there is no marker / 鍵と世代
 */
export function parseMarker(
  description: string | null,
): { key: string; generation: number } | null {
  const m = MARKER_RE.exec(description ?? '');
  return m ? { key: m[1], generation: Number(m[2]) } : null;
}

/**
 * Whether a task status means the task is finished.
 *
 * @param status - Task.status / タスクの状態
 * @returns True for done, completed and cancelled / 終端なら true
 */
export function isTerminalStatus(status: string): boolean {
  return TERMINAL_STATUSES.has(status);
}

/** A group chosen for filing, with the generation to write in its marker. */
export interface PlannedFiling {
  group: AlertGroup;
  generation: 1 | 2;
}

/**
 * Decides which groups to file now: drops duplicates, applies the single
 * 14-day reissue, then fills the open-task cap heaviest-first, oldest-first.
 *
 * @param input - Open groups, existing tasks and the clock / 入力
 * @returns What to file and why the rest was skipped / 起票対象と見送り理由
 */
export function decideFilings(input: {
  groups: AlertGroup[];
  existing: ExistingSecurityTask[];
  now: Date;
}): { toFile: PlannedFiling[]; skipped: { key: string; reason: SkipReason }[] } {
  const { groups, existing, now } = input;
  const openCount = existing.filter((e) => !e.done).length;
  const slots = Math.max(0, MAX_OPEN_TASKS - openCount);
  const toFile: PlannedFiling[] = [];
  const skipped: { key: string; reason: SkipReason }[] = [];
  const ordered = [...groups].sort(
    (a, b) =>
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      a.oldestCreatedAt.getTime() - b.oldestCreatedAt.getTime(),
  );
  for (const group of ordered) {
    const mine = existing.filter((e) => e.key === group.key);
    let generation: 1 | 2 = 1;
    let skip: SkipReason | null = null;
    if (mine.some((e) => !e.done)) skip = 'open_task_exists';
    else if (mine.length > 0) {
      if (mine.some((e) => e.generation >= 2)) skip = 'already_reissued';
      else {
        const finished = Math.max(...mine.map((e) => e.finishedAt?.getTime() ?? now.getTime()));
        // NOTE: A missing finish time counts as "just now" so an unknown date never reissues.
        if (now.getTime() - finished < REISSUE_AFTER_DAYS * DAY_MS) skip = 'recently_completed';
        else generation = 2;
      }
    }
    if (!skip && toFile.length >= slots) skip = 'open_cap_reached';
    if (skip) skipped.push({ key: group.key, reason: skip });
    else toFile.push({ group, generation });
  }
  return { toFile, skipped };
}

/**
 * Picks the one theme that receives the tasks: the smallest id among
 * auto-run-enabled themes whose repository is the alerts' repository.
 *
 * @param themes - Candidate themes with their resolved repo / 候補テーマ
 * @param repo - `owner/name` the alerts belong to / 対象リポジトリ
 * @returns Theme id, or null when none qualifies / テーマ id
 */
export function pickTargetTheme(
  themes: { id: number; repo: string | null; enabled: boolean }[],
  repo: string,
): number | null {
  const want = repo.toLowerCase();
  const ids = themes
    .filter((t) => t.enabled && t.repo?.toLowerCase() === want)
    .map((t) => t.id)
    .sort((a, b) => a - b);
  return ids.length > 0 ? ids[0] : null;
}

// Re-exported so callers keep one import path for the alert rules.
export { parseAlerts, parseGhPaginated, severityOf, sanitizeToken } from './security-alert-parse';
