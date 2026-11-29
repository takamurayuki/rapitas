/**
 * Intake enrichment
 *
 * Derives a thin task spec's missing items from its description and persists
 * them. Not responsible for judging whether the result is adequate
 * (intake-gate.ts).
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { readWorkflowFile } from '../workflow/workflow-file-utils';
import { recordTransition } from '../workflow/transition-recorder';
import { writeTaskCriteria, type CriteriaWriteDb } from '../task/task-criteria-write';
import { computeCriteriaRevision } from '../task/task-criteria-revision';
import { deriveTaskSpec } from '../task/task-spec-deriver';
import { createNotification } from '../communication/notification-service';
import {
  mergeSpecFieldWithDropped,
  parseSpecArray,
  type SpecField,
  type SpecQualityInput,
} from './spec-quality-checker';

const log = createLogger('intake-gate');

/** The task fields the gate reads — typed loosely so a pre-migration Prisma
 * client (no goals/constraints/acceptanceCriteria columns) degrades gracefully
 * to "fields absent → treated as missing" instead of crashing. */
export interface IntakeTaskRow extends SpecQualityInput {
  id: number;
  title: string;
  workflowStatus: string | null;
  /** Backlog-promoted (auto-filed) task — its intake question may be auto-adopted. */
  autoCreatedFromBacklog?: boolean | null;
}

/** A criteria column as read (typed loosely in IntakeTaskRow) back in its stored form. */
const storedColumn = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** One derived item the cap kept out, as recorded on `intake_enriched`. */
interface DroppedItem {
  field: SpecField;
  item: string;
  reason: string;
}

const DROPPED_REASON = '項目数の上限に空きがないため、説明文から導いた追加の項目を採らなかった';

/** Say which derived items were left out: task 1602 lost items with no sign of it. */
async function announceDropped(task: IntakeTaskRow, dropped: DroppedItem[]): Promise<void> {
  log.warn({ taskId: task.id, dropped }, '[intake] Derived spec items left out by the cap');
  await createNotification({
    type: 'system',
    title: '取り込みで追加の項目を採りませんでした',
    message: `タスク #${task.id}「${task.title}」で、上限のため ${dropped.length} 件の項目を足していません（元の項目は残っています）。`,
    link: `/tasks?taskId=${task.id}`,
    metadata: { taskId: task.id, dropped },
  }).catch(() => {});
}

/**
 * Derive a spec from the description (+ prior answer) and persist any net-new
 * items. Returns the post-merge spec view, or null when nothing was added.
 *
 * @param taskId - Task being enriched. / 対象タスクID
 * @param task - The row the merge is built on. / マージの元にする行
 * @returns The merged spec, or null when nothing was written. / マージ後の仕様
 */
export async function enrichSpec(
  taskId: number,
  task: IntakeTaskRow,
): Promise<SpecQualityInput | null> {
  const priorAnswer = await readWorkflowFile(taskId, 'question');
  const basis = [task.description ?? '', priorAnswer ?? ''].join('\n\n').trim();
  if (!basis) return null;

  const { spec, source } = await deriveTaskSpec(basis);
  if (source !== 'ai') return null;

  const dropped: DroppedItem[] = [];
  const merge = (field: SpecField): string[] => {
    const result = mergeSpecFieldWithDropped(task[field], spec[field]);
    dropped.push(...result.dropped.map((item) => ({ field, item, reason: DROPPED_REASON })));
    return result.merged;
  };
  const goals = merge('goals');
  const constraints = merge('constraints');
  const acceptanceCriteria = merge('acceptanceCriteria');

  const grew =
    goals.length > parseSpecArray(task.goals).length ||
    constraints.length > parseSpecArray(task.constraints).length ||
    acceptanceCriteria.length > parseSpecArray(task.acceptanceCriteria).length;
  if (!grew && dropped.length === 0) return null;

  if (grew) {
    // NOTE: Through writeTaskCriteria like every criteria write on an existing
    // task (companion design 4.5.1): it refuses while a jury holds the lock or
    // a verdict is pending. The merge above was built on the criteria read at
    // the START of the gate, and the AI call in between can take a while — so
    // the write is bound to THAT read's revision. A person who changed the
    // criteria meanwhile wins: criteria_changed_since discards the enrichment
    // instead of writing a merge of the old lists over their edit.
    // No activity: bound to the read it merged from, an enrichment only
    // appends (or narrows a whole-suite wording in place), so criterion
    // numbers don't shift.
    const written = await writeTaskCriteria(prisma as unknown as CriteriaWriteDb, {
      taskId,
      next: { goals, constraints, acceptanceCriteria },
      expectedCriteriaRevision: computeCriteriaRevision({
        goals: storedColumn(task.goals),
        constraints: storedColumn(task.constraints),
        acceptanceCriteria: storedColumn(task.acceptanceCriteria),
      }),
      actor: 'system:intake',
      recordActivity: false,
    });
    if (!written.ok) {
      log.info({ taskId, reason: written.reason }, '[intake] Spec enrichment not written');
      return null;
    }
  }
  await recordTransition({
    taskId,
    fromStatus: task.workflowStatus ?? null,
    toStatus: task.workflowStatus ?? 'draft',
    actor: 'system',
    cause: 'intake_enriched',
    phase: 'research',
    metadata: {
      goals: goals.length,
      constraints: constraints.length,
      acceptanceCriteria: acceptanceCriteria.length,
      ...(dropped.length > 0 ? { dropped } : {}),
    },
  });
  if (dropped.length > 0) await announceDropped(task, dropped);

  return grew ? { description: task.description, goals, constraints, acceptanceCriteria } : null;
}
