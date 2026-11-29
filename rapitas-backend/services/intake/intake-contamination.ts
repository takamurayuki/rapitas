/**
 * Intake contamination
 *
 * Detects acceptance criteria lifted from another cited task, and pauses the
 * task with a question naming them. Not responsible for deciding when to ask
 * again (intake-gate.ts).
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { resolveWorkflowDir, writeWorkflowFile } from '../workflow/workflow-file-utils';
import { recordTransition } from '../workflow/transition-recorder';
import { notifyIntakeQuestionPending } from '../communication/notification-service';
import {
  extractReferencedTaskIds,
  findContaminatedCriteria,
  type ContaminatedCriterion,
} from './spec-coherence-checker';
import { parseSpecArray } from './spec-quality-checker';
import type { IntakeTaskRow } from './intake-enrich';

const log = createLogger('intake-gate');

/**
 * Criteria on this task that carry another task's subject matter.
 *
 * Only tasks this spec actually cites are considered, and never the task
 * itself — a task may legitimately quote its own title.
 *
 * The task's own text is passed through as well, because the second detection
 * path needs no lookup: a title of the form `#666「…」` carries the other
 * task's subject inside this one, and criteria drawn from that quoted span are
 * about the cited task by construction.
 */
export async function findLiftedCriteria(task: IntakeTaskRow): Promise<ContaminatedCriterion[]> {
  const criteria = parseSpecArray(task.acceptanceCriteria);
  if (criteria.length === 0) return [];

  const ownText = `${task.title} ${task.description ?? ''}`;
  const ids = extractReferencedTaskIds(ownText).filter((id) => id !== task.id);
  if (ids.length === 0) return [];

  const referenced = await prisma.task.findMany({
    where: { id: { in: ids } },
    select: { id: true, title: true },
  });
  return findContaminatedCriteria(criteria, referenced, ownText);
}

/**
 * Pause the task and say which criteria belong to which other task.
 *
 * Deliberately concrete: it names the criterion, the phrase, and the task the
 * phrase came from, because that is what a reader needs to decide whether to
 * rewrite the criteria or keep them. The generic 「仕様が不十分」 question would
 * not have helped here — the spec was not insufficient, it was misdirected.
 */
export async function raiseContaminationQuestion(
  task: IntakeTaskRow,
  contaminated: ContaminatedCriterion[],
): Promise<void> {
  const resolved = await resolveWorkflowDir(task.id);
  if (!resolved) {
    log.warn({ taskId: task.id }, '[intake-gate] cannot resolve workflow dir — skipping question');
    return;
  }
  const lines = [
    '# 仕様確認: 受入基準が別タスクの内容を含んでいます',
    '',
    `タスク「${task.title}」の受入基準に、参照している別タスクが導入した用語がそのまま現れています。`,
    'ゴールアンカー生成が観測元タスクの内容を取り込んだ可能性があります。',
    '',
    '## 該当する受入基準',
    '',
  ];
  for (const c of contaminated) {
    lines.push(`- 受入基準${c.index}: ${c.criterion}`);
    lines.push(
      `  - タスク #${c.sourceTaskId} の用語: ${c.phrases.map((p) => `「${p}」`).join(' ')}`,
    );
  }
  lines.push(
    '',
    '## 判断してください',
    '',
    `- **A: 受入基準はこのタスクのものではない** — 基準を書き直してください。このタスク（${task.title}）が実際に達成すべきことを基準にします`,
    '- **B: 受入基準は正しい** — 参照タスクと同じ用語を使うのが妥当な場合はこちらを選んでください。このまま実行します',
    '',
    'A の場合、受入基準を訂正してから回答してください（訂正すると修復予算もリセットされます）。',
  );
  await writeWorkflowFile(task.id, 'question', lines.join('\n'));

  const fromStatus = task.workflowStatus ?? 'draft';
  await prisma.task.update({
    where: { id: task.id },
    data: { workflowStatus: 'awaiting_question', updatedAt: new Date() },
  });
  await recordTransition({
    taskId: task.id,
    fromStatus,
    toStatus: 'awaiting_question',
    actor: 'system',
    cause: 'intake_question',
    phase: 'question',
    metadata: {
      previousStatus: fromStatus,
      kind: 'spec_change',
      reason: 'criteria_contamination',
      criteria: contaminated.map((c) => c.index),
      sourceTaskIds: [...new Set(contaminated.map((c) => c.sourceTaskId))],
    },
  });
  await notifyIntakeQuestionPending({ taskId: task.id, taskTitle: task.title }).catch(() => {});
}
