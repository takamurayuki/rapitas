/**
 * self-check-record
 *
 * Storage of the implementer's self-check record (TimelineEvent
 * `self_check_recorded`, no schema change) and the section that hands the
 * last hold's reasons back to the implementer (task 1583). Not responsible
 * for deciding the handoff (self-check-handoff.ts / self-check-apply.ts).
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import {
  SELF_CHECK_CAUSES,
  countConsecutiveHolds,
  countPriorQuestions,
  rowsToCover,
  type HandoffDecision,
  type HandoffJob,
  type SelfCheckRecord,
} from './self-check-handoff';

const log = createLogger('workflow:self-check');
// NOTE: Loaded lazily — several suites stub memory/timeline with appendEvent only,
// and a static named import of queryEvents would fail to link there.
const timeline = () => import('../../memory/timeline');

/** Correlation id of one task's self-check records. */
export function selfCheckCorrelationId(taskId: number): string {
  return `self-check-${taskId}`;
}

/**
 * Append the implementer's self-check record.
 *
 * @param taskId - Task / タスクID
 * @param record - runId, scenario coverage and dismissals / 記録
 * @param decision - The decision computed when it was saved / 保存時の判定
 */
export async function saveSelfCheckRecord(
  taskId: number,
  record: SelfCheckRecord,
  decision: HandoffDecision,
): Promise<void> {
  await (
    await timeline()
  ).appendEvent({
    eventType: 'self_check_recorded',
    actorType: 'agent',
    correlationId: selfCheckCorrelationId(taskId),
    payload: { taskId, ...record, decision, recordedAt: new Date().toISOString() },
  });
}

/**
 * The newest self-check record of a task.
 *
 * @param taskId - Task / タスクID
 * @returns The record with its saved decision, or null / 最新の記録（無ければ null）
 */
export async function loadSelfCheckRecord(
  taskId: number,
): Promise<(SelfCheckRecord & { decision?: HandoffDecision }) | null> {
  const { events } = await (
    await timeline()
  ).queryEvents({
    eventType: 'self_check_recorded',
    correlationId: selfCheckCorrelationId(taskId),
    limit: 1,
  });
  const p = events[0]?.payload as (SelfCheckRecord & { decision?: HandoffDecision }) | undefined;
  return p && typeof p.runId === 'string' ? p : null;
}

/** Collaborators of {@link buildSelfCheckHoldSection}. */
export interface HoldSectionDeps {
  latestJob(taskId: number): Promise<HandoffJob | null>;
  loadRecord(taskId: number): Promise<SelfCheckRecord | null>;
  readTask(
    taskId: number,
  ): Promise<{ acceptanceCriteria: string | null; description: string | null } | null>;
}

function defaultHoldSectionDeps(): HoldSectionDeps {
  return {
    latestJob: async (taskId) => (await import('../verification-job-store')).getLatestJob(taskId),
    loadRecord: loadSelfCheckRecord,
    readTask: (taskId) =>
      prisma.task.findUnique({
        where: { id: taskId },
        select: { acceptanceCriteria: true, description: true },
      }) as ReturnType<HoldSectionDeps['readTask']>,
  };
}

/**
 * The section that hands the last hold's reasons back to the implementer:
 * blockers, the scenario rows to cover and the findings already dismissed.
 *
 * @param taskId - Task / タスクID
 * @param language - Output language / 出力言語
 * @param deps - Collaborators / 協調オブジェクト
 * @returns Markdown section, or '' when the task was not held / 節（保留されていなければ空）
 */
export async function buildSelfCheckHoldSection(
  taskId: number,
  language: 'ja' | 'en',
  deps: HoldSectionDeps = defaultHoldSectionDeps(),
): Promise<string> {
  try {
    // One query: the recent transitions tell both whether this cycle was held and why.
    const recent = await prisma.workflowTransition.findMany({
      where: { taskId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 30,
      select: { cause: true, metadata: true },
    });
    const causes = recent.map((r) => r.cause);
    const inCycle = countConsecutiveHolds(causes) > 0 || countPriorQuestions(causes) > 0;
    const hold = recent.find(
      (r) => r.cause === SELF_CHECK_CAUSES.hold || r.cause === SELF_CHECK_CAUSES.question,
    );
    if (!hold || !inCycle) return '';
    const meta = JSON.parse(String(hold.metadata ?? '{}')) as Pick<HandoffDecision, 'blockers'>;
    const [job, record, task] = await Promise.all([
      deps.latestJob(taskId),
      deps.loadRecord(taskId),
      deps.readTask(taskId),
    ]);
    const { resolveAcceptanceCriteria } =
      await import('../../agents/verification/acceptance-self-check');
    const rows = rowsToCover({ job, acceptanceCriteria: resolveAcceptanceCriteria(task ?? {}) });
    return renderHoldSection(
      language,
      meta.blockers ?? [],
      rows.map((r) => r.id),
      record,
    );
  } catch (err) {
    log.warn({ err, taskId }, '[self-check] hold section unavailable');
    return '';
  }
}

/**
 * Render the hold section (pure).
 *
 * @param language - Output language / 出力言語
 * @param blockers - Blockers of the last hold / 直近の保留理由
 * @param rowIds - Scenario ids to cover / 対応すべき場面ID
 * @param record - The latest self-check record / 最新の記録
 * @returns Markdown section / 節
 */
export function renderHoldSection(
  language: 'ja' | 'en',
  blockers: HandoffDecision['blockers'],
  rowIds: string[],
  record: SelfCheckRecord | null,
): string {
  const ja = language === 'ja';
  const list = blockers.map(
    (b) => `- \`${b.kind}\`: ${b.detail}${b.ids?.length ? ` (${b.ids.join(', ')})` : ''}`,
  );
  const dismissed = (record?.dismissals ?? []).map((d) => `- \`${d.key}\`: ${d.reason}`);
  return [
    ja
      ? '## 前回の自己確認で検証に進めなかった理由'
      : '## Why the last self-check did not reach the verifier',
    ja
      ? '次の理由で検証に出していません。直してから自己検証と POST /self-check をやり直してください。'
      : 'The task was held before the verifier for these reasons. Fix them, then re-run self-verification and POST /self-check.',
    ...(list.length ? list : ['- (none)']),
    ja ? '\n### 対応が必要な場面ID' : '\n### Scenario ids to cover',
    rowIds.length ? rowIds.join(', ') : '- (none)',
    ja ? '\n### 却下済みの指摘' : '\n### Dismissed findings',
    ...(dismissed.length ? dismissed : ['- (none)']),
  ].join('\n');
}
