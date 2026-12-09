/**
 * answered-resume-priority
 *
 * Task 1857: a task stopped by a question during implementation or verification
 * holds a worktree with partial work, so once answered it takes a free slot
 * before work that has not started. Judges which released parks are such tasks,
 * moves them to the front and records why one did not start. Not responsible
 * for the filters it must still pass, nor for judging whether a park ended.
 */
import { logCycleEvent } from '../../observability';
import { createLogger } from '../../../config/logger';
import type { PrismaClient } from '../../../generated/prisma-postgres';
import type { SelectionResult } from './auto-run-selection-types';
import type { ParkedItem } from './parallel/parked-item';
import type { ParkKind } from './parallel/parked-mark';

const log = createLogger('answered-resume-priority');

// NOTE: 'recheck' is here because claiming a `decision` park writes the re-check mark, which
// parks the task again as `recheck` when it now overlaps a running one.
const ANSWER_PARK_KINDS: ReadonlyArray<ParkKind> = ['decision', 'recheck'];

/** The WorkflowTransition columns the judgement reads. */
export interface AnsweredTransition {
  id: number;
  taskId: number;
  fromStatus: string | null;
  toStatus: string;
  cause: string;
  metadata: string | null;
  createdAt: Date;
}

/** Where the task stands now. */
export interface AnsweredCurrent {
  workflowStatus: string | null;
  workflowMode?: string | null;
}

type Stage = 'implement' | 'verify';

function stageOf(status: string | null, workflowMode?: string | null): Stage | null {
  if (status === 'plan_approved') return 'implement';
  // Lightweight has no plan phase: research_done is where its implementer runs.
  if (status === 'research_done' && workflowMode === 'lightweight') return 'implement';
  if (status === 'in_progress' || status === 'verify_done') return 'verify';
  return null;
}

/** The status the task was in when it asked; unreadable metadata falls back to fromStatus. */
function statusBeforeQuestion(row: AnsweredTransition): string | null {
  try {
    const meta = JSON.parse(row.metadata ?? 'null') as { previousStatus?: unknown } | null;
    if (typeof meta?.previousStatus === 'string') return meta.previousStatus;
  } catch {
    // Not JSON: fromStatus carries the same fact for every writer.
  }
  return row.fromStatus;
}

/** Whether the question at `index` was answered and its stage has not finished since. */
function answeredAndUnfinished(rows: AnsweredTransition[], index: number, stage: Stage): boolean {
  const resolved = rows.findIndex(
    (r, i) => i > index && r.fromStatus === 'awaiting_question' && r.toStatus !== r.fromStatus,
  );
  if (resolved < 0) return false;
  return !rows
    .slice(resolved + 1)
    .some(
      (r) =>
        ((r.toStatus === 'verify_done' || r.toStatus === 'completed') &&
          r.fromStatus !== r.toStatus) ||
        r.cause === 'phase_completed:verifier' ||
        (stage === 'implement' && r.cause === 'phase_completed:implementer'),
    );
}

/**
 * Whether a released park is implementation or verification work that a
 * person's answer unblocked.
 *
 * @param kind - Kind of the released mark / 解けた印の種類
 * @param transitions - The task's transitions, any order / タスクの遷移
 * @param current - Current status and mode / 現在の状態
 * @returns True when it goes before work that has not started / 先に選ぶなら true
 */
export function isAnsweredResume(
  kind: ParkKind,
  transitions: AnsweredTransition[],
  current: AnsweredCurrent,
): boolean {
  const { workflowStatus, workflowMode } = current;
  if (!ANSWER_PARK_KINDS.includes(kind)) return false;
  if (workflowStatus === null || workflowStatus === 'draft') return false;
  const rows = [...transitions].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id,
  );
  const questions = rows.flatMap((r, index) =>
    r.toStatus === 'awaiting_question'
      ? [{ index, stage: stageOf(statusBeforeQuestion(r), workflowMode) }]
      : [],
  );
  if (questions.length === 0) {
    return kind === 'decision' && stageOf(workflowStatus, workflowMode) !== null;
  }
  if (kind === 'decision' && questions[questions.length - 1]!.stage) return true;
  // A later research or plan question (a revision) does not drop the unfinished work.
  return questions.some((q) => q.stage && answeredAndUnfinished(rows, q.index, q.stage));
}

/**
 * The answered tasks among the released parks, from one transition read. A
 * failed read answers none, which leaves the order as it was.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param candidates - Selection candidates / 候補
 * @param released - Parked items whose wait ended, by task id / 解けた待機
 * @returns Task ids to evaluate first / 先に評価するタスクID
 */
export async function findAnsweredResumes(
  prisma: PrismaClient,
  candidates: Array<{ id: number } & AnsweredCurrent>,
  released: ReadonlyMap<number, ParkedItem>,
): Promise<Set<number>> {
  const targets = candidates.filter((c) => {
    const kind = released.get(c.id)?.mark.kind;
    return kind !== undefined && ANSWER_PARK_KINDS.includes(kind);
  });
  const readable = targets.filter((c) => c.workflowStatus && c.workflowStatus !== 'draft');
  if (readable.length === 0) return new Set();
  try {
    const rows = (await prisma.workflowTransition.findMany({
      where: { taskId: { in: readable.map((c) => c.id) } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        taskId: true,
        fromStatus: true,
        toStatus: true,
        cause: true,
        metadata: true,
        createdAt: true,
      },
    })) as AnsweredTransition[];
    return new Set(
      readable
        .filter((c) =>
          isAnsweredResume(
            released.get(c.id)!.mark.kind,
            rows.filter((r) => r.taskId === c.id),
            c,
          ),
        )
        .map((c) => c.id),
    );
  } catch (err) {
    log.warn({ err }, 'transition history unreadable — answered tasks keep their usual order');
    return new Set();
  }
}

/**
 * Stable partition: answered candidates first, each group keeps its order.
 *
 * @param ordered - Candidates in selection order / 選定順の候補
 * @param answered - Ids to put first / 先にするID
 * @returns Reordered candidates / 並べ替え後の候補
 */
export function putAnsweredFirst<T extends { id: number }>(
  ordered: T[],
  answered: ReadonlySet<number>,
): T[] {
  if (answered.size === 0) return ordered;
  return [
    ...ordered.filter((c) => answered.has(c.id)),
    ...ordered.filter((c) => !answered.has(c.id)),
  ];
}

const LOG_INTERVAL_MS = 300_000;
const lastLogged = new Map<string, number>();
let clock: () => number = Date.now;

/** Emit sink; tests replace it because logCycleEvent writes nothing under test. */
export type AnsweredEmit = (fields: Record<string, unknown>) => void;
const defaultEmit: AnsweredEmit = (fields) => logCycleEvent('task.deferred', fields);
let emit: AnsweredEmit = defaultEmit;

/**
 * Test-only: replace the cycle-log sink; no argument restores it.
 *
 * @param sink - Replacement sink / 差し替える出力先
 */
export function setAnsweredEmit(sink?: AnsweredEmit): void {
  emit = sink ?? defaultEmit;
}

/**
 * Test-only: forget what was logged and replace or restore the clock.
 *
 * @param now - Replacement clock; omitted = the real one / 差し替える時計
 */
export function resetAnsweredLog(now?: () => number): void {
  lastLogged.clear();
  clock = now ?? Date.now;
}

/**
 * Record, per answered task that was not chosen, what went first or why it was
 * passed over.
 *
 * @param themeId - Theme / テーマID
 * @param answered - Answered tasks of this selection / 回答済みのタスク
 * @param result - Selection result / 選定結果
 * @param poolIds - Candidates the selection could pick from / 選べた候補
 */
export function recordAnsweredOutcome(
  themeId: number,
  answered: ReadonlySet<number>,
  result: SelectionResult,
  poolIds: ReadonlySet<number>,
): void {
  const chosen = result.found ? result.taskId : undefined;
  for (const taskId of answered) {
    if (taskId === chosen) continue;
    const refusal = result.rejected?.find((r) => r.taskId === taskId);
    let reason = refusal?.reason ?? 'not_chosen';
    if (!refusal && !poolIds.has(taskId)) reason = 'solo_wait_drain';
    else if (!refusal && result.deferred?.includes(taskId)) reason = 'open_pr_overlap';
    // Selection runs every tick; only a changed outcome is worth a new line.
    const key = `${themeId}:${taskId}:${chosen}:${reason}`;
    const last = lastLogged.get(key);
    if (last !== undefined && clock() - last < LOG_INTERVAL_MS) continue;
    lastLogged.set(key, clock());
    emit({
      theme: themeId,
      task: taskId,
      cause: 'answered_not_started',
      reason,
      detail: refusal?.detail.slice(0, 300),
      chosen,
      msg: 'answered task waiting for a slot did not start',
    });
  }
}
