/**
 * collect-codeql-repair
 *
 * Decides whether a PR's red aggregate `CodeQL` check gives the CI repair
 * something to fix, and records why when it does not. NOT responsible for
 * bouncing the task (auto-merge-ci-failure) or for the gh parsing
 * (code-scanning-alerts).
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { recordTransition } from '../transition-recorder';
import { readHoldStatus } from '../auto-merge-steps/hold-status';
import {
  buildAlertSection,
  classifyAlerts,
  defaultGhRunner,
  readCodeqlAlerts,
  readPrFiles,
  type GhRunner,
} from './code-scanning-alerts';

const log = createLogger('workflow:code-scanning');

/**
 * The aggregate code-scanning check. `CodeQL Analysis (...)` jobs are separate,
 * merge-blocking checks the ordinary CI repair already handles.
 */
export const CODEQL_CHECK_NAME = 'CodeQL';
/** WorkflowTransition.cause recording why a red CodeQL check was not repaired. */
export const CODEQL_SKIPPED_CAUSE = 'auto_merge_codeql_skipped';

export type CodeqlSkipReason = 'alerts_unreadable' | 'no_alerts' | 'scope_unreadable';

export type CodeqlRepair =
  | { kind: 'none' }
  | { kind: 'repair'; section: string }
  | { kind: 'skipped'; reason: CodeqlSkipReason }
  | { kind: 'head_changed' };

interface CodeqlTarget {
  taskId: number;
  cwd: string;
  prNumber: number;
  baseBranch: string;
}

/** Head SHA via `gh api`, null when unreadable. */
async function readHead(run: GhRunner, c: CodeqlTarget): Promise<string | null> {
  try {
    const body = JSON.parse(
      await run(['api', `repos/{owner}/{repo}/pulls/${c.prNumber}`], c.cwd),
    ) as { head?: { sha?: unknown } };
    return typeof body.head?.sha === 'string' && body.head.sha ? body.head.sha : null;
  } catch (err) {
    log.warn({ err, prNumber: c.prNumber }, '[code-scanning] Failed to read the PR head');
    return null;
  }
}

/** Record the skip once per head SHA and reason. Never throws. */
async function recordSkip(
  c: CodeqlTarget,
  headSha: string,
  reason: CodeqlSkipReason,
): Promise<void> {
  try {
    const rows = await prisma.workflowTransition.findMany({
      where: { taskId: c.taskId, cause: CODEQL_SKIPPED_CAUSE },
      select: { metadata: true },
    });
    const seen = rows.some((row) => {
      try {
        const meta = JSON.parse(row.metadata ?? '{}') as { headSha?: unknown; reason?: unknown };
        return meta.headSha === headSha && meta.reason === reason;
      } catch {
        return false;
      }
    });
    if (seen) return;
  } catch (err) {
    // A duplicate row is harmless; a missing reason is not.
    log.warn({ err, taskId: c.taskId }, '[code-scanning] Failed to read earlier skip records');
  }
  const status = await readHoldStatus(c.taskId);
  await recordTransition({
    taskId: c.taskId,
    fromStatus: status,
    toStatus: status,
    actor: 'system',
    cause: CODEQL_SKIPPED_CAUSE,
    phase: 'verify',
    metadata: { headSha, prNumber: c.prNumber, reason },
  }).catch((err) => log.warn({ err, taskId: c.taskId }, '[code-scanning] Failed to record skip'));
}

/** Resolve to null instead of throwing, logging what could not be read. */
async function orNull<T>(promise: Promise<T>, c: CodeqlTarget, what: string): Promise<T | null> {
  return promise.catch((err) => {
    log.warn({ err, taskId: c.taskId, prNumber: c.prNumber }, `[code-scanning] ${what}`);
    return null;
  });
}

/** Alerts → section, or the reason there is nothing to repair. */
async function evaluate(
  c: CodeqlTarget,
  run: GhRunner,
): Promise<{ section: string } | { reason: CodeqlSkipReason }> {
  const alerts = await orNull(
    readCodeqlAlerts(run, c.cwd, `refs/pull/${c.prNumber}/merge`),
    c,
    'Failed to read PR alerts',
  );
  if (alerts === null) return { reason: 'alerts_unreadable' };
  if (alerts.length === 0) return { reason: 'no_alerts' };

  const files = await orNull(readPrFiles(run, c.cwd, c.prNumber), c, 'Failed to read PR files');
  const base = await orNull(
    readCodeqlAlerts(run, c.cwd, `refs/heads/${encodeURIComponent(c.baseBranch)}`),
    c,
    'Failed to read base alerts',
  );
  // Neither readable → no way to tell what the agent may touch.
  if (files === null && base === null) return { reason: 'scope_unreadable' };

  const classified = classifyAlerts(
    alerts,
    files && new Set(files),
    base && new Set(base.map((a) => a.number)),
  );
  return {
    section: buildAlertSection(classified, {
      changedFiles: files === null,
      baseAlerts: base === null,
    }),
  };
}

/**
 * Collect the CodeQL repair instructions for a PR. gh is called only when the
 * aggregate `CodeQL` check is red.
 *
 * @param c - PR coordinates and task id / 対象候補
 * @param checks - Checks reported for the PR / PR の全チェック
 * @param run - gh runner (replaced in tests) / gh 実行関数
 * @returns What the watcher should do; never throws / 監視が取る扱い
 */
export async function collectCodeqlRepair(
  c: CodeqlTarget,
  checks: Array<{ name: string; bucket: string }>,
  run: GhRunner = defaultGhRunner,
): Promise<CodeqlRepair> {
  if (!checks.some((ch) => ch.name === CODEQL_CHECK_NAME && ch.bucket === 'fail')) {
    return { kind: 'none' };
  }
  const before = await readHead(run, c);
  const result = await evaluate(c, run);
  const after = await readHead(run, c);
  // A push during the read would hand the agent findings of an old head.
  if (before && after && before !== after) return { kind: 'head_changed' };

  if ('section' in result) return { kind: 'repair', section: result.section };
  await recordSkip(c, before ?? after ?? 'unknown', result.reason);
  log.info(
    { taskId: c.taskId, prNumber: c.prNumber, reason: result.reason },
    '[code-scanning] CodeQL is red but there is nothing to repair',
  );
  return { kind: 'skipped', reason: result.reason };
}
