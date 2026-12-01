/**
 * plan-breadth-gate
 *
 * Sends a saved plan back to research_done when its declaration covers too many
 * existing files (task 1679). Shared by the HTTP, CLI and API save paths. Fails
 * open; the hold in plan-breadth-records is the backstop after the last bounce.
 */
import { execFile } from 'child_process';
import { existsSync } from 'fs';
import { promisify } from 'util';
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { countWithFailClosed } from '../../../utils/database/fail-closed-count';
import { resolveLatestSessionWorktree } from '../../agents/agent-session-resolver';
import { resolveTaskWorkingDirectory } from '../../task/task-resolver';
import { reserveCritique } from '../phase-critic/critic-inflight';
import { parsePlanDeclaration } from '../plan-deviation/declaration-parser';
import { withPlanWriteLock } from '../plan-growth/plan-version-record';
import { recordTransition } from '../transition-recorder';
import { archiveWorkflowFile } from '../workflow-file-utils';
import { scheduleWorkflowRedispatch } from '../workflow-redispatch';
import { findBroadPatterns, type BroadPattern } from './plan-breadth-check';
import {
  describeViolations,
  hashPlan,
  MAX_PLAN_BREADTH_BOUNCES,
  PLAN_BREADTH_EXHAUSTED_CAUSE,
  PLAN_BREADTH_FAILED_CAUSE,
  PLAN_BREADTH_PASSED_CAUSE,
} from './plan-breadth-records';

const log = createLogger('workflow:plan-breadth');

/** Outcome of the check. */
export interface PlanBreadthOutcome {
  /** The plan was sent back: the task is at research_done and must not be approved. */
  bounced: boolean;
  reasons: string[];
}

const PASS: PlanBreadthOutcome = { bounced: false, reasons: [] };

/** First existing directory: latest session worktree, task, then theme. */
async function resolveCountingDir(taskId: number): Promise<string | null> {
  const session = await resolveLatestSessionWorktree(taskId);
  const dirs = await resolveTaskWorkingDirectory(taskId);
  const candidates = [session?.worktreePath, dirs?.workingDirectory, dirs?.theme?.workingDirectory];
  return candidates.find((d): d is string => !!d && existsSync(d)) ?? null;
}

/** Tracked and untracked (not ignored) files of the whole repository. */
async function listRepositoryFiles(dir: string): Promise<string[]> {
  const { stdout } = await promisify(execFile)(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '--full-name', '-z', '--', ':/'],
    { cwd: dir, encoding: 'utf8', timeout: 15_000, maxBuffer: 32 * 1024 * 1024 },
  );
  return stdout.split('\0').filter(Boolean);
}

/** Offending patterns; empty (with a warning) when the files cannot be listed. */
async function measure(taskId: number, patterns: string[]): Promise<BroadPattern[] | null> {
  const dir = await resolveCountingDir(taskId);
  if (!dir) {
    log.warn({ taskId }, '[plan-breadth] no working directory — declaration not checked');
    return null;
  }
  const outside = patterns.filter(
    (p) =>
      /^(?:[A-Za-z]:|[\\/])/.test(p) &&
      !p.replace(/\\/g, '/').toLowerCase().startsWith(dir.replace(/\\/g, '/').toLowerCase()),
  );
  if (outside.length > 0) {
    log.warn({ taskId, outside }, '[plan-breadth] absolute patterns cannot be counted');
  }
  return findBroadPatterns(patterns, await listRepositoryFiles(dir), dir);
}

/**
 * The live plan body, only when it is the one that was judged. Reads the row
 * directly: readWorkflowFile may import a legacy file through writeWorkflowFile,
 * which takes the plan write lock this runs under and would deadlock.
 */
async function readJudgedBody(taskId: number, judged: string): Promise<string | null> {
  const row = await prisma.workflowFile.findFirst({
    where: { taskId, fileType: 'plan' },
    orderBy: { updatedAt: 'desc' },
    select: { content: true },
  });
  if (!row) return null;
  const live = hashPlan(row.content);
  if (live === hashPlan(judged)) return row.content;
  // The stdout-extraction path passes the body as it was before sanitising.
  const { sanitizeMarkdownContent } = await import('../../../utils/common/mojibake-detector');
  return live === hashPlan(sanitizeMarkdownContent(judged).content) ? row.content : null;
}

/**
 * Record the verdict, or send the plan back and archive it. The caller holds the
 * plan write lock, so the body matched here is still the one archived.
 */
async function applyVerdict(input: {
  taskId: number;
  content: string;
  fromStatus: string;
  violations: BroadPattern[];
  language: 'ja' | 'en';
}): Promise<PlanBreadthOutcome> {
  const { taskId, content, fromStatus, violations, language } = input;
  const body = await readJudgedBody(taskId, content);
  if (body === null) {
    log.warn({ taskId }, '[plan-breadth] the plan changed or is gone — verdict dropped');
    return PASS;
  }
  const bounces = await countWithFailClosed(
    prisma.workflowTransition.count({ where: { taskId, cause: PLAN_BREADTH_FAILED_CAUSE } }),
    MAX_PLAN_BREADTH_BOUNCES,
    log,
    { taskId },
    'plan-breadth bounces',
  );
  const metadata = { contentHash: hashPlan(body), violations };
  const exhausted = bounces >= MAX_PLAN_BREADTH_BOUNCES;
  if (violations.length === 0 || exhausted) {
    if (violations.length === 0 && bounces === 0) return PASS;
    await recordTransition({
      taskId,
      fromStatus,
      toStatus: fromStatus,
      actor: 'system',
      cause: violations.length === 0 ? PLAN_BREADTH_PASSED_CAUSE : PLAN_BREADTH_EXHAUSTED_CAUSE,
      phase: 'plan',
      metadata,
    });
    return PASS;
  }
  // The state change and the record the harvest guard reads commit together.
  const moved = await prisma.$transaction(async (tx) => {
    const updated = await tx.task.updateMany({
      where: { id: taskId, workflowStatus: fromStatus },
      data: { workflowStatus: 'research_done', updatedAt: new Date() },
    });
    if (updated.count === 0) return false;
    await tx.workflowTransition.create({
      data: {
        taskId,
        fromStatus,
        toStatus: 'research_done',
        actor: 'system',
        cause: PLAN_BREADTH_FAILED_CAUSE,
        phase: 'plan',
        metadata: JSON.stringify(metadata),
      },
    });
    return true;
  });
  if (!moved) return PASS;
  await archiveWorkflowFile(taskId, 'plan');
  return { bounced: true, reasons: describeViolations(violations, language) };
}

/**
 * Check a just-saved plan and send it back when its declaration is too broad.
 *
 * @param input - Task, saved plan, the status the save left it in, language / 入力一式
 * @returns Whether it was sent back, and why / 差し戻しの有無と理由
 */
export async function applyPlanBreadthGate(input: {
  taskId: number;
  content: string;
  /** Status the task must still be in; the API path checks before advancing. */
  fromStatus?: string;
  language?: 'ja' | 'en';
}): Promise<PlanBreadthOutcome> {
  const { taskId, content, fromStatus = 'plan_created', language = 'ja' } = input;
  const parsed = parsePlanDeclaration(content);
  if (parsed.source !== 'fence' || parsed.declaration.files.length === 0) return PASS;
  // NOTE: Taken before the first await so no auto-approval slips in meanwhile.
  const release = reserveCritique(taskId);
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { workflowStatus: true },
    });
    if (task?.workflowStatus !== fromStatus) return PASS;
    // Counting runs outside the lock; a save made meanwhile voids the verdict.
    const violations = await measure(taskId, parsed.declaration.files);
    if (!violations) return PASS;
    const outcome = await withPlanWriteLock(taskId, () =>
      applyVerdict({ taskId, content, fromStatus, violations, language }),
    );
    if (outcome.bounced) {
      scheduleWorkflowRedispatch(taskId, PLAN_BREADTH_FAILED_CAUSE, language);
      log.warn({ taskId, violations }, '[plan-breadth] plan sent back: declaration too broad');
    }
    return outcome;
  } catch (err) {
    log.warn({ err, taskId }, '[plan-breadth] check failed — proceeding');
    return PASS;
  } finally {
    release();
  }
}
