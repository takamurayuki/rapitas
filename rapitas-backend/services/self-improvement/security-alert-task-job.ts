/**
 * security-alert-task-job
 *
 * Periodic `security_alert_tasks` backlog job: reads open code-scanning and
 * Dependabot alerts through gh and files a fix task for each overdue group.
 * Not responsible for the filing rules (security-alert-tasks.ts) or the task
 * body (security-alert-task-payload.ts).
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { createTask } from '../task/task-mutations';
import type { CreateTaskInput } from '../task/task-mutation.types';
import { getDisabledThemeIds } from '../scheduling/theme-backlog-override-service';
import { buildSecurityTaskPayload } from './security-alert-task-payload';
import {
  MARKER_PREFIX,
  decideFilings,
  groupAlerts,
  isOverdue,
  isTerminalStatus,
  parseAlerts,
  parseGhPaginated,
  parseMarker,
  pickTargetTheme,
  type AlertSource,
  type ExistingSecurityTask,
  type SecurityAlert,
  type SkipReason,
} from './security-alert-tasks';

const execFileAsync = promisify(execFile);
const log = createLogger('self-improvement:security-alert-tasks');

const SOURCES: AlertSource[] = ['code-scanning', 'dependabot'];
const GH_TIMEOUT_MS = 30_000;
const REPO_NAME_RE = /^[\w.-]+\/[\w.-]+$/;

/** A security task row as the dedupe lookup needs it. */
export interface StoredSecurityTask {
  description: string | null;
  status: string;
  completedAt: Date | null;
  updatedAt: Date;
}

/** Everything the job touches outside itself; tests replace all of it. */
export interface SecurityAlertJobDeps {
  now(): Date;
  /** `owner/name` of the repo at `workingDirectory` (default: this checkout), or null. */
  resolveRepo(workingDirectory?: string): Promise<string | null>;
  /** Themes whose auto-run is enabled and not switched off for this job. */
  listEnabledThemes(): Promise<{ id: number; workingDirectory: string }[]>;
  /** Parsed gh JSON of the open alerts of one kind. */
  fetchAlerts(repo: string, source: AlertSource): Promise<unknown>;
  listSecurityTasks(): Promise<StoredSecurityTask[]>;
  createTask(input: CreateTaskInput): Promise<unknown>;
}

/** Outcome of one run; `failure` is set only when nothing could be decided. */
export interface SecurityAlertJobResult {
  filed: number;
  skipped: { key: string; reason: SkipReason }[];
  failure: string | null;
}

function fail(failure: string): SecurityAlertJobResult {
  log.warn({ failure }, 'Security alert task job did not run');
  return { filed: 0, skipped: [], failure };
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Reads the alerts of every source; one unreadable or malformed source fails
 * the whole run so a blind source is never mistaken for "no alerts".
 */
async function loadAlerts(
  deps: SecurityAlertJobDeps,
  repo: string,
): Promise<{ alerts: SecurityAlert[] } | { failure: string }> {
  const alerts: SecurityAlert[] = [];
  for (const source of SOURCES) {
    let raw: unknown;
    try {
      raw = await deps.fetchAlerts(repo, source);
    } catch (err) {
      return { failure: `gh failed for ${source}: ${describeError(err)}` };
    }
    const parsed = parseAlerts(source, raw);
    if (!parsed.ok) return { failure: parsed.reason };
    alerts.push(...parsed.alerts);
  }
  return { alerts };
}

function toExisting(rows: StoredSecurityTask[]): ExistingSecurityTask[] {
  const out: ExistingSecurityTask[] = [];
  for (const row of rows) {
    const marker = parseMarker(row.description);
    if (!marker) continue;
    out.push({
      key: marker.key,
      generation: marker.generation,
      done: isTerminalStatus(row.status),
      finishedAt: row.completedAt ?? row.updatedAt,
    });
  }
  return out;
}

async function chooseTheme(deps: SecurityAlertJobDeps, repo: string): Promise<number | null> {
  // Ascending id and first match wins, so the smallest qualifying id is found
  // without a cap on the number of themes and without resolving the rest.
  const themes = [...(await deps.listEnabledThemes())].sort((a, b) => a.id - b.id);
  for (const t of themes) {
    const themeRepo = await deps.resolveRepo(t.workingDirectory).catch(() => null);
    if (pickTargetTheme([{ id: t.id, repo: themeRepo, enabled: true }], repo) !== null) return t.id;
  }
  return null;
}

/**
 * Files fix tasks for overdue security alerts.
 *
 * @param deps - gh, DB and clock (tests inject fakes) / 外部依存（テストで差し替え）
 * @returns Filed count, skip reasons and the failure reason if any / 結果
 */
export async function runSecurityAlertTaskJob(
  deps: SecurityAlertJobDeps,
): Promise<SecurityAlertJobResult> {
  const now = deps.now();
  let repo: string | null;
  try {
    repo = await deps.resolveRepo();
  } catch (err) {
    return fail(`repository could not be resolved: ${describeError(err)}`);
  }
  if (!repo || !REPO_NAME_RE.test(repo)) return fail('repository could not be resolved');

  const loaded = await loadAlerts(deps, repo);
  if ('failure' in loaded) return fail(loaded.failure);
  const groups = groupAlerts(loaded.alerts.filter((a) => isOverdue(a, now)));
  if (groups.length === 0) return { filed: 0, skipped: [], failure: null };

  let existing: ExistingSecurityTask[];
  let themeId: number | null;
  try {
    existing = toExisting(await deps.listSecurityTasks());
    themeId = await chooseTheme(deps, repo);
  } catch (err) {
    // A failed lookup must not look like "nothing exists" — that would refile duplicates.
    return fail(`lookup failed: ${describeError(err)}`);
  }
  if (themeId === null) {
    log.info(
      { repo, overdue: groups.length },
      'No auto-run enabled theme for the repo; not filing',
    );
    return { filed: 0, skipped: [{ key: '*', reason: 'no_enabled_theme' }], failure: null };
  }

  const { toFile, skipped } = decideFilings({ groups, existing, now });
  let filed = 0;
  for (const { group, generation } of toFile) {
    try {
      await deps.createTask(buildSecurityTaskPayload(group, generation, themeId));
      filed += 1;
      log.info({ key: group.key, generation, themeId }, 'Filed security alert task');
    } catch (err) {
      log.warn({ err, key: group.key }, 'Failed to file security alert task (non-fatal)');
      skipped.push({ key: group.key, reason: 'create_failed' });
    }
  }
  return { filed, skipped, failure: null };
}

/**
 * Scheduler entrance: returns the filed count, and throws when the run could
 * not read the alerts so the failure reaches the logs and notifications.
 *
 * @param deps - Dependencies (default: real gh and DB) / 依存（既定は本物）
 * @returns Number of tasks filed / 起票数
 * @throws {Error} When gh or the lookup failed / gh や照会の失敗時
 */
export async function runSecurityAlertTaskJobHandler(
  deps: SecurityAlertJobDeps = defaultDeps(),
): Promise<number> {
  const result = await runSecurityAlertTaskJob(deps);
  if (result.failure) throw new Error(`security_alert_tasks failed: ${result.failure}`);
  return result.filed;
}

function ghBinary(): string {
  return process.platform === 'win32' ? 'C:\\Program Files\\GitHub CLI\\gh.exe' : 'gh';
}

async function gh(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync(ghBinary(), args, {
    cwd,
    timeout: GH_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

/**
 * Builds the alert reader on top of a gh runner.
 *
 * @param runGh - Runs gh with the given args and returns stdout / gh 実行関数
 * @returns A fetchAlerts that throws on any output that is not paged JSON arrays / 取得関数
 */
export function createGhFetchAlerts(
  runGh: (args: string[]) => Promise<string>,
): SecurityAlertJobDeps['fetchAlerts'] {
  return async (repo, source) =>
    parseGhPaginated(
      await runGh(['api', '--paginate', `repos/${repo}/${source}/alerts?state=open&per_page=100`]),
    );
}

function defaultDeps(): SecurityAlertJobDeps {
  return {
    now: () => new Date(),
    resolveRepo: async (workingDirectory) => {
      const out = await gh(
        ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'],
        workingDirectory,
      );
      return out.trim() || null;
    },
    listEnabledThemes: async () => {
      const [runs, disabled] = await Promise.all([
        prisma.themeAutoRun.findMany({ where: { enabled: true }, select: { themeId: true } }),
        getDisabledThemeIds('security_alert_tasks'),
      ]);
      const ids = runs.map((r) => r.themeId).filter((id) => !disabled.has(id));
      if (ids.length === 0) return [];
      const themes = await prisma.theme.findMany({
        where: { id: { in: ids }, workingDirectory: { not: null } },
        select: { id: true, workingDirectory: true },
      });
      return themes.flatMap((t) =>
        t.workingDirectory ? [{ id: t.id, workingDirectory: t.workingDirectory }] : [],
      );
    },
    fetchAlerts: createGhFetchAlerts((args) => gh(args)),
    listSecurityTasks: () =>
      prisma.task.findMany({
        where: { description: { startsWith: MARKER_PREFIX } },
        select: { description: true, status: true, completedAt: true, updatedAt: true },
      }),
    createTask: (input) => createTask(prisma, input),
  };
}
