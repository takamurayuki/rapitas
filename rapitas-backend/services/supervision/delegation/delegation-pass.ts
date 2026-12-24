/**
 * delegation-pass
 *
 * One delegation pass, run at the end of the shadow-answer pass (task 1746):
 * bring the per-kind states in line with the start-up setting, demote a kind
 * whose delegated answers did worse than its shadow answers (or cannot be
 * read), then answer the waiting questions of the kinds still active. A
 * failing task never stops the others. NOT responsible for the drafts.
 */
import { createLogger } from '../../../config/logger';
import { isCriteriaRevisionCurrent } from '../../workflow/question-timeout/criteria-revision-check';
import { isThemeHeldForDelegation } from '../../workflow/delegated-answer-theme-gate';
import { parseQuestionOptionsBlock } from '../../workflow/question-options-parser';
import type { CriteriaRevisionDb } from '../../task/task-criteria-revision';
import type { TransitionRow } from '../answer-records/answer-record-collect';
import { questionKindOf } from '../answer-records/answer-record-group';
import { readShadowRows, readTaskTransitions, type StoredShadow } from '../shadow/shadow-records';
import type { ShadowDb } from '../shadow/shadow-types';
import { applyDelegatedAnswer, type ApplyAnswer, type DelegationAuditDb } from './delegation-apply';
import {
  computeBaseline,
  evaluateDemotion,
  readDelegatedAnswers,
  type DemotionReadDb,
  type TaskOutcomeSource,
} from './delegation-demotion';
import { judgeDelegationEligibility } from './delegation-exclusion';
import {
  appendState,
  readEnabledKinds,
  reconcileDelegationStates,
  type DelegationKind,
  type DelegationState,
  type DelegationStateDb,
} from './delegation-policy';
import {
  recordDelegationSkip,
  type DelegationSkipReason,
  type DelegationSkipWriteDb,
} from './delegation-skip-record';

const log = createLogger('supervision:delegation');

/** Replacements of one pass. */
export interface DelegationPassDeps {
  applyAnswer: ApplyAnswer;
  /** Start-up setting; defaults to process.env. */
  env?: Record<string, string | undefined>;
  now?: Date;
  /** Whether the task's latest execution was stopped; failure counts as stopping. */
  isStopping?: (taskId: number) => Promise<boolean>;
}

export interface DelegationPassResult {
  applied: number;
  conflicts: number;
  demoted: number;
  /** Questions left to a person, by reason. */
  skipped: Record<string, number>;
}

/** Tables read here beyond the shadow slice. */
interface ExtraDb {
  task: {
    findMany(
      args: unknown,
    ): Promise<{ id: number; themeId: number | null; updatedAt: Date; autoRunExcluded: boolean }[]>;
  };
  workflowTransition: { findFirst(args: unknown): Promise<TransitionRow | null> };
  workflowFile: {
    findFirst(
      args: unknown,
    ): Promise<{ id: number; sha256: string; updatedAt: Date; content: string } | null>;
  };
  themeAutoRun: { findFirst(args: unknown): Promise<{ enabled: boolean; status: string } | null> };
}

const defaultIsStopping = async (taskId: number) =>
  (await import('../../workflow/publication-cancellation-guard')).isLatestExecutionCancelled(
    taskId,
  );

let loggedKinds: string | null = null;

/** The transitions and status of each task the rows of one kind belong to. */
async function sourcesFor(db: ShadowDb, stored: StoredShadow[], kind: string) {
  const tasks = new Map<number, TaskOutcomeSource>();
  for (const { row } of stored) {
    if (row.category !== kind || row.state !== 'judged' || tasks.has(row.taskId)) continue;
    const task = await db.task.findUnique({
      where: { id: row.taskId },
      select: { id: true, workflowStatus: true, themeId: true },
    });
    tasks.set(row.taskId, {
      transitions: await readTaskTransitions(db, row.taskId),
      status: task ? task.workflowStatus : undefined,
    });
  }
  return tasks;
}

/** Demote the kind when its delegated answers did worse; false when it must not answer now. */
async function stillActive(
  db: ShadowDb,
  kind: DelegationKind,
  stored: { id: number; state: DelegationState },
  now: Date,
  result: DelegationPassResult,
): Promise<boolean> {
  try {
    const answers = await readDelegatedAnswers(
      db as unknown as DemotionReadDb,
      kind,
      stored.state,
      now,
    );
    const verdict = evaluateDemotion(stored.state, answers);
    if (!verdict.demote) return true;
    const written = await appendState(db as unknown as DelegationStateDb, stored.id, {
      ...stored.state,
      state: 'demoted',
      reason: verdict.reason,
      at: now.toISOString(),
    });
    log.warn(
      {
        kind,
        reason: verdict.reason,
        bad: verdict.bad,
        baselineBad: verdict.baselineBad,
        written: !!written,
      },
      '[delegation] kind demoted to shadow answers',
    );
    if (written) result.demoted += 1;
  } catch (err) {
    // A read failure is not an unreadable outcome: skip this pass, demote nothing.
    log.warn({ err, kind }, '[delegation] outcomes could not be read — not answering this pass');
  }
  return false;
}

async function themePaused(db: ExtraDb, themeId: number | null): Promise<boolean> {
  if (themeId === null) return false;
  try {
    const run = await db.themeAutoRun.findFirst({
      where: { themeId },
      select: { enabled: true, status: true },
    });
    // NOTE: Same rule as the confirmation re-check, which catches a pause after this choice.
    return isThemeHeldForDelegation(run);
  } catch {
    return true;
  }
}

/** A read failure answers false: the version could not be confirmed. */
async function revisionCurrent(db: ShadowDb, taskId: number, pause: TransitionRow) {
  try {
    const row = await (db as unknown as CriteriaRevisionDb).task.findUnique({
      where: { id: taskId },
      select: { goals: true, constraints: true, acceptanceCriteria: true },
    });
    return isCriteriaRevisionCurrent(pause.metadata, row);
  } catch {
    return false;
  }
}

/**
 * One delegation pass.
 *
 * @param db - Prisma client (shadow slice; the other tables are read through it). / クライアント
 * @param deps - Answer entry, setting and clock. / 差し替え
 * @returns What the pass did. / 結果
 */
export async function runDelegationPass(
  db: ShadowDb,
  deps: DelegationPassDeps,
): Promise<DelegationPassResult> {
  const now = deps.now ?? new Date();
  const extra = db as unknown as ExtraDb;
  const result: DelegationPassResult = { applied: 0, conflicts: 0, demoted: 0, skipped: {} };
  const enabled = readEnabledKinds(deps.env);
  if (loggedKinds !== enabled.join(',')) {
    loggedKinds = enabled.join(',');
    log.info({ enabled }, '[delegation] kinds listed in the start-up setting');
  }
  const { stored } = await readShadowRows(db);
  const states = await reconcileDelegationStates(
    db as unknown as DelegationStateDb,
    enabled,
    now,
    async (kind) =>
      computeBaseline(
        kind,
        stored.map((s) => s.row),
        await sourcesFor(db, stored, kind),
        now,
      ),
  );
  const active = new Set<string>();
  for (const [kind, s] of states) {
    if (s?.state.state === 'active' && (await stillActive(db, kind, s, now, result)))
      active.add(kind);
  }
  if (active.size === 0) return result;

  const pending = new Map(
    stored.filter((s) => s.row.state === 'pending').map((s) => [s.row.key, s]),
  );
  const waiting = await extra.task.findMany({
    where: { workflowStatus: 'awaiting_question', status: { notIn: ['done', 'cancelled'] } },
    select: { id: true, themeId: true, updatedAt: true, autoRunExcluded: true },
    orderBy: { id: 'asc' },
  });
  const leave = async (reason: DelegationSkipReason, pause: TransitionRow | null) => {
    result.skipped[reason] = (result.skipped[reason] ?? 0) + 1;
    // Without a stop transition there is nothing to identify the question by.
    if (pause) await recordDelegationSkip(db as unknown as DelegationSkipWriteDb, pause, reason);
  };
  for (const task of waiting) {
    try {
      const pause = await extra.workflowTransition.findFirst({
        where: { taskId: task.id, toStatus: 'awaiting_question' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      const file = await extra.workflowFile.findFirst({
        where: { taskId: task.id, fileType: 'question' },
        select: { id: true, sha256: true, updatedAt: true, content: true },
      });
      if (!pause || !file) {
        await leave('no_question', pause);
        continue;
      }
      const shadow = pending.get(`pause:${pause.id}`) ?? null;
      const blockKind = parseQuestionOptionsBlock(file.content)?.kind;
      const verdict = judgeDelegationEligibility({
        activeKinds: active,
        pauseCause: pause.cause,
        questionKind: questionKindOf(
          { key: `pause:${pause.id}`, pause, rows: [] },
          pause,
          blockKind,
        ),
        content: file.content,
        shadow: shadow?.row ?? null,
        criteriaRevisionCurrent: await revisionCurrent(db, task.id, pause),
        task: {
          autoRunExcluded: task.autoRunExcluded,
          themePaused: await themePaused(extra, task.themeId),
          stopping: await (deps.isStopping ?? defaultIsStopping)(task.id).catch(() => true),
        },
      });
      if (!verdict.ok || !shadow) {
        await leave(verdict.ok ? 'no_shadow' : verdict.reason, pause);
        continue;
      }
      const activations = verdict.kinds.flatMap((category) => {
        const activationId = states.get(category)?.state.activationId;
        return activationId ? [{ category, activationId }] : [];
      });
      if (activations.length !== verdict.kinds.length) {
        await leave('no_activation', pause);
        continue;
      }
      const outcome = await applyDelegatedAnswer(
        db as unknown as DelegationAuditDb,
        {
          taskId: task.id,
          pauseTransitionId: pause.id,
          file,
          taskUpdatedAt: task.updatedAt,
          category: verdict.category,
          activations,
          shadowActionId: shadow.id,
          selections: verdict.selections,
        },
        { applyAnswer: deps.applyAnswer, now },
      );
      if (outcome === 'applied') result.applied += 1;
      else result.conflicts += 1;
    } catch (err) {
      log.warn({ err, taskId: task.id }, '[delegation] a question failed — the next pass retries');
    }
  }
  return result;
}
