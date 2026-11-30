/**
 * review-viewpoints
 *
 * Rejection findings learned as viewpoint types (task 1586): show the related
 * ones to the implementer and the self-review, and report whether they recur.
 * Every entry point fails soft — the dispatch and the daily report must ship.
 * The database-touching modules load lazily, so importing this barrel from the
 * dispatch path or the report never requires the timeline or the database.
 */
import { createLogger } from '../../../config/logger';
import { appendViewpointProbes } from '../../workflow/workflow-verification-evidence-prompt';
import { changeScope, selectViewpoints, type SelectedViewpoint } from './viewpoint-select';

const log = createLogger('self-improvement:review-viewpoints');

const store = () => import('./viewpoint-store');
const proposals = () => import('./viewpoint-proposals');

async function related(scope: string[], now: Date): Promise<SelectedViewpoint[]> {
  // No scope, nothing can relate: skip the reads entirely.
  if (scope.length === 0) return [];
  const { ingestViewpoints, readObservations } = await store();
  const { readApprovedViewpointProbes } = await proposals();
  await ingestViewpoints(now);
  return selectViewpoints(await readObservations(now), scope, await readApprovedViewpointProbes());
}

/**
 * The implementer constraints with the related past findings in the self-check
 * section, noting what was shown.
 *
 * @param taskId - Task / タスクID
 * @param constraints - Implementer constraints / 制約文
 * @param artifacts - plan.md and research.md / 計画と調査
 * @param language - Prompt language / 言語
 * @param now - Current time / 現在時刻
 * @returns The constraints; unchanged when nothing relates or a read fails / 制約文
 */
export async function withReviewViewpoints(
  taskId: number,
  constraints: string,
  artifacts: { plan: string | null; research: string | null },
  language: 'ja' | 'en',
  now: Date = new Date(),
): Promise<string> {
  try {
    const selected = await related(changeScope(artifacts.plan, artifacts.research), now);
    if (selected.length === 0) return constraints;
    const { recordInjections } = await store();
    await recordInjections(
      taskId,
      selected.map((v) => v.typeId),
      now,
    ).catch((err: unknown) => log.warn({ err, taskId }, '[review-viewpoints] Not noted'));
    return appendViewpointProbes(
      constraints,
      selected.map((v) => v.line[language]),
      language,
    );
  } catch (err) {
    log.warn({ err, taskId }, '[review-viewpoints] Unavailable — constraints unchanged');
    return constraints;
  }
}

/**
 * The related past findings for the self-review of a task (task 1583's table).
 *
 * @param taskId - Task / タスクID
 * @param planContent - plan.md of the verification job / 検証ジョブの計画
 * @param now - Current time / 現在時刻
 * @returns One line per viewpoint; [] when nothing relates or a read fails / 観点の行
 */
export async function loadPastViewpoints(
  taskId: number,
  planContent: string | null | undefined,
  now: Date = new Date(),
): Promise<string[]> {
  try {
    let research: string | null = null;
    if (!planContent) {
      const { readWorkflowFile } = await import('../../workflow/workflow-file-utils');
      research = await readWorkflowFile(taskId, 'research');
    }
    const selected = await related(changeScope(planContent ?? null, research), now);
    return selected.map((v) => v.line.ja);
  } catch (err) {
    log.warn({ err, taskId }, '[review-viewpoints] Unavailable for the self-review');
    return [];
  }
}

/**
 * The daily report section; also files wording candidates for stalled types.
 *
 * @param now - Current time / 現在時刻
 * @returns Markdown section, saying so when the records cannot be read / 節
 */
export async function loadViewpointReportSection(now: Date = new Date()): Promise<string> {
  try {
    const { ingestViewpoints, readInjections, readObservations } = await store();
    const { proposeStalledViewpoints } = await proposals();
    const { dailyMisses, formatViewpointSection, stalledViewpoints, viewpointStats } =
      await import('./viewpoint-stats');
    await ingestViewpoints(now);
    const observations = await readObservations(now);
    const injections = await readInjections(now);
    const stalled = stalledViewpoints(observations, injections, now);
    const section = formatViewpointSection({
      stats: viewpointStats(observations, injections),
      misses: dailyMisses(observations, now),
      stalled,
    });
    await proposeStalledViewpoints(stalled, observations, now).catch((err: unknown) =>
      log.warn({ err }, '[review-viewpoints] Candidates not filed'),
    );
    return section;
  } catch (err) {
    log.warn({ err }, '[review-viewpoints] Daily summary unavailable');
    return '## 過去に指摘された観点\n\n観点の記録を集計できませんでした。';
  }
}
