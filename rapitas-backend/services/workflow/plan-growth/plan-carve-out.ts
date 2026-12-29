/**
 * Plan Carve-Out
 *
 * Carves the growth of a re-planned version out to a follow-up task (task
 * 1622): moves the task back to research_done with the carve-out on record,
 * files one follow-up (theme, priority and project inherited) that waits for
 * the task, and asks the planner to plan within the baseline again. Re-running
 * is safe: follow-ups are found by their marker, and an unfinished carve-out is
 * completed by recoverPendingCarveOuts. Deciding whether to carve is the gate's.
 */
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import { carveOutSpec } from '../../memory/idea-task-spec';
import { inheritGoalLink } from '../../task/parent-goal-fields';
import { CARVE_OUT_CAUSE } from '../plan-decision/decision-timeline';
import { inheritBoundaryTable, withBoundaryCriterion } from '../task-fit/auto-split/inherit';
import { withCommonCriteria } from '../task-fit/auto-split/task-fit-split-parts';
import { scheduleWorkflowRedispatch } from '../workflow-redispatch';
import { PLAN_GROWTH_EVENTS, readGrowthState } from './plan-baseline';

const log = createLogger('plan-carve-out');

/** First line of a follow-up's description. Not `分割元: #`, which forbids splitting it. */
export const CARVE_OUT_MARKER_PREFIX = '範囲の切り出し元: #';

const markerOf = (taskId: number, seq: number) => `${CARVE_OUT_MARKER_PREFIX}${taskId} / ${seq}`;

/** What widened the plan, as read from the latest scope-changing input. */
export interface GrowthOrigin {
  kind: 'question_answer' | 'revision' | 'none';
  /** sourceLabel or source of the record, when any. */
  label: string | null;
  text: string;
}

/** Input of carveOutGrowth. */
export interface CarveOutInput {
  taskId: number;
  /** Status and updatedAt read by the gate; the move is conditional on both. */
  fromStatus: string;
  expectedUpdatedAt: Date;
  sha256: string;
  baselineFiles: string[];
  addedFiles: string[];
  origin: GrowthOrigin;
  /** False when the caller drives the next phase itself (runner). */
  redispatch: boolean;
  language: 'ja' | 'en';
}

/** Outcome of carveOutGrowth. */
export type CarveOutResult =
  | { result: 'carved'; followUpTaskIds: number[] }
  | { result: 'status_moved' };

const chains = new Map<number, Promise<unknown>>();

/**
 * Run `fn` after every earlier growth check or recovery of the same task.
 * Separate from withPlanWriteLock: the gate can be reached from a plan save.
 *
 * @param taskId - Task / 対象タスク
 * @param fn - Work to run / 処理
 * @returns fn's result / fn の結果
 */
export function withGrowthLock<T>(taskId: number, fn: () => Promise<T>): Promise<T> {
  const run = (chains.get(taskId) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined);
  chains.set(taskId, tail);
  void tail.then(() => {
    if (chains.get(taskId) === tail) chains.delete(taskId);
  });
  return run;
}

function instructionOf(taskId: number, seq: number, baseline: string[], carved: string[]) {
  const list = (files: string[]) =>
    files.length ? files.map((f) => `- ${f}`).join('\n') : '- なし';
  return [
    `範囲の切り出し（システム）: 次のファイルはこの計画では扱わず、後続タスク（${markerOf(taskId, seq)}）へ回した。計画から除き、基準の範囲で計画し直す。`,
    '',
    '切り出したファイル:',
    list(carved),
    '',
    '基準の宣言ファイル:',
    list(baseline),
  ].join('\n');
}

async function findFollowUps(taskId: number): Promise<number[]> {
  const rows = await prisma.task.findMany({
    where: { description: { startsWith: `${CARVE_OUT_MARKER_PREFIX}${taskId} / ` } },
    orderBy: { id: 'asc' },
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

/** Steps 3–6: file (or reuse) the follow-up, link it, lift the exclusion, settle. */
async function settle(taskId: number, seq: number, newFiles: string[], origin?: GrowthOrigin) {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      title: true,
      description: true,
      themeId: true,
      priority: true,
      projectId: true,
      milestoneId: true,
      workspaceId: true,
      autoRunExcluded: true,
    },
  });
  if (!task) throw new Error('task not found');
  if (newFiles.length > 0) {
    const marker = markerOf(taskId, seq);
    let filed = await prisma.task.findFirst({
      where: { description: { startsWith: `${marker}\n` } },
      select: { id: true },
    });
    if (!filed) {
      // NOTE: Imported here so loading the gate does not pull the task service in.
      const { createTask } = await import('../../task/task-mutations');
      // 作成APIの副作用より前、INSERT時点から依存未登録の後続を実行対象外にする。
      // 共通の作成処理を維持し、この呼び出しだけに初期値を適用する。
      const filingDb = prisma.$extends({
        query: {
          task: {
            create({ args, query }) {
              args.data = { ...args.data, autoRunExcluded: true, workspaceId: task.workspaceId };
              return query(args);
            },
          },
        },
      }) as typeof prisma;
      const reason = origin?.text.trim() ? `\n\n## 範囲を広げた入力\n${origin.text.trim()}` : '';
      // Every row: this path has no plan that names the rows a carve-out covers (#1936).
      const boundary = inheritBoundaryTable(taskId, task.description);
      const table = boundary ? `\n\n${boundary.section}` : '';
      filed = await createTask(filingDb, {
        title: `範囲の切り出し: #${taskId} の増分（${newFiles.length}件）`,
        description: `${marker}\n\n元のタスク #${taskId}「${task.title}」の計画の作り直しで増えた範囲を切り出した。\n\n## 追加しようとしたファイル\n${newFiles.map((f) => `- ${f}`).join('\n')}${reason}${table}`,
        themeId: task.themeId ?? undefined,
        priority: task.priority ?? undefined,
        ...inheritGoalLink(task),
        ...carveOutSpec(taskId, newFiles),
        acceptanceCriteria: withBoundaryCriterion(
          withCommonCriteria([
            `切り出したファイル（${newFiles.join('、')}）に必要な変更を行い、元のタスク #${taskId} の完了後の状態で関連テストが通る`,
          ]),
          task.description,
          {},
        ),
      });
      if (!filed) throw new Error('could not file the follow-up');
    }
    // Out of auto-run until the dependency is in place (lifted below).
    await prisma.task.update({
      where: { id: filed.id },
      data: {
        autoRunExcluded: true,
        ...(task.workspaceId != null ? { workspaceId: task.workspaceId } : {}),
      },
    });
    const { setPrerequisites } = await import('../../task/task-dependencies');
    const linked = await setPrerequisites(filed.id, [taskId]);
    if (!linked.ok) throw new Error(`dependency of #${filed.id} refused`);
    const { isExcludedByOperator } = await import('../question-timeout/question-hold-record');
    if (!(await isExcludedByOperator(prisma, taskId, task.autoRunExcluded))) {
      await prisma.task.update({ where: { id: filed.id }, data: { autoRunExcluded: false } });
    }
  }
  const followUpTaskIds = await findFollowUps(taskId);
  await prisma.timelineEvent.create({
    data: {
      eventType: PLAN_GROWTH_EVENTS.settled,
      actorType: 'system',
      correlationId: `task_${taskId}`,
      payload: JSON.stringify({ seq, followUpTaskIds }),
    },
  });
  return followUpTaskIds;
}

/**
 * Carve a growth out. The status move and its record commit together.
 *
 * @param input - Task, the read version and the growth / タスク・読んだ版・増分
 * @returns carved with the follow-ups (empty when filing failed and waits for
 *   recoverPendingCarveOuts), or status_moved when the task moved meanwhile / 結果
 * @throws When the status move itself cannot be written / 状態の更新の失敗
 */
export async function carveOutGrowth(input: CarveOutInput): Promise<CarveOutResult> {
  const { taskId } = input;
  const moved = await prisma.$transaction(async (tx) => {
    const res = await tx.task.updateMany({
      where: { id: taskId, workflowStatus: input.fromStatus, updatedAt: input.expectedUpdatedAt },
      data: { workflowStatus: 'research_done', updatedAt: new Date() },
    });
    if (res.count === 0) return null;
    const prior = await tx.workflowTransition.findMany({
      where: { taskId, cause: CARVE_OUT_CAUSE },
      select: { metadata: true },
    });
    const carvedBefore = new Set<string>();
    for (const p of prior) {
      const meta = JSON.parse(p.metadata ?? '{}') as { newFiles?: unknown };
      if (Array.isArray(meta.newFiles)) for (const f of meta.newFiles) carvedBefore.add(String(f));
    }
    const seq = prior.length + 1;
    const newFiles = input.addedFiles.filter((f) => !carvedBefore.has(f));
    await tx.workflowTransition.create({
      data: {
        taskId,
        fromStatus: input.fromStatus,
        toStatus: 'research_done',
        actor: 'system',
        cause: CARVE_OUT_CAUSE,
        phase: 'plan',
        metadata: JSON.stringify({
          seq,
          sha256: input.sha256,
          baselineFiles: input.baselineFiles,
          addedFiles: input.addedFiles,
          newFiles,
          origin: input.origin,
          instruction: instructionOf(taskId, seq, input.baselineFiles, input.addedFiles),
        }),
      },
    });
    return { seq, newFiles };
  });
  if (!moved) return { result: 'status_moved' };
  let followUpTaskIds: number[] = [];
  try {
    followUpTaskIds = await settle(taskId, moved.seq, moved.newFiles, input.origin);
  } catch (err) {
    // The move is committed; recoverPendingCarveOuts files the follow-up later.
    log.warn({ err, taskId, seq: moved.seq }, '[plan-carve-out] filing failed — left to recovery');
  }
  log.info({ taskId, seq: moved.seq, followUpTaskIds }, '[plan-carve-out] carved the growth out');
  // Always, so a failed filing never strands the task at research_done.
  if (input.redispatch) scheduleWorkflowRedispatch(taskId, 'plan_growth_carve_out', input.language);
  return { result: 'carved', followUpTaskIds };
}

/**
 * Complete carve-outs whose follow-up was not settled (a crash between the
 * move and the filing). Caller must hold withGrowthLock.
 *
 * @param taskId - Task / 対象タスク
 * @returns Number of carve-outs completed / 完了させた件数
 */
export async function recoverPendingCarveOutsInLock(taskId: number): Promise<number> {
  const state = await readGrowthState(taskId);
  let done = 0;
  for (const carve of state.carveOuts) {
    if (state.settledSeqs.has(carve.seq)) continue;
    await settle(taskId, carve.seq, carve.newFiles);
    done += 1;
  }
  return done;
}

/**
 * Locked form of recoverPendingCarveOutsInLock.
 *
 * @param taskId - Task / 対象タスク
 * @returns Number of carve-outs completed / 完了させた件数
 */
export function recoverPendingCarveOuts(taskId: number): Promise<number> {
  return withGrowthLock(taskId, () => recoverPendingCarveOutsInLock(taskId));
}

/**
 * Verifier prompt section naming the follow-ups, or '' when nothing was carved.
 *
 * @param taskId - Task / 対象タスク
 * @param language - Output language / 出力言語
 * @returns Markdown section or '' / 節（無ければ空文字）
 */
export async function buildCarveOutVerifierSection(
  taskId: number,
  language: 'ja' | 'en',
): Promise<string> {
  await recoverPendingCarveOuts(taskId).catch((err: unknown) => {
    log.warn({ err, taskId }, '[plan-carve-out] recovery before the verifier section failed');
  });
  // Logged, not thrown: the verifier context is fail-soft, but a lost section must be findable.
  const ids = await findFollowUps(taskId).catch((err: unknown) => {
    log.warn({ err, taskId }, '[plan-carve-out] could not read the follow-ups for the verifier');
    return [] as number[];
  });
  if (ids.length === 0) return '';
  const list = ids.map((id) => `#${id}`).join('、');
  return language === 'ja'
    ? `# 範囲の切り出し\n\n計画の作り直しで基準より広がった範囲を、後続タスク ${list} へ切り出した。verify.md の \`## 未解決の懸念事項\` に切り出したタスク番号（${list}）を書くこと。切り出した範囲は未実装でも欠落として扱わない。`
    : `# Carved-out scope\n\nScope that grew past the baseline was carved out to follow-up tasks ${ids.map((id) => `#${id}`).join(', ')}. Write these task numbers under \`## 未解決の懸念事項\` in verify.md. Do not treat the carved-out scope as missing.`;
}
