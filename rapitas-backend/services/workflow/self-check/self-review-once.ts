/**
 * self-review-once
 *
 * The once-per-task limit around the self-review panel (task 1587): claims the
 * run before starting a model, stores the result before handing it out, and on
 * later verification runs carries the findings over until their file changes.
 * Storage is TimelineEvent (no schema change). Does not decide the handoff.
 */
import { createLogger } from '../../../config/logger';
import { buildScenarioRows } from '../../agents/verification/review-criteria';
import type { TimelineEventType } from '../../memory/types';
import { annotatePatchLines, readFileState } from './self-review-evidence';
import { runSelfReviewPanel, type PanelModelCall } from './self-review-panel';
import {
  SELF_REVIEW_MODEL,
  type SelfReviewFinding,
  type SelfReviewResult,
} from './self-review-runner';

const log = createLogger('workflow:self-review-once');

/** Event types of one task's panel records. */
export const PANEL_EVENTS = {
  claimed: 'self_review_panel_claimed',
  finished: 'self_review_panel_finished',
  resolution: 'self_review_panel_resolution',
} as const satisfies Record<string, TimelineEventType>;

/** Correlation id of one task's panel records. */
export function panelCorrelationId(taskId: number): string {
  return `self-review-panel-${taskId}`;
}

/** The job's cache inputs the self-review needs. */
export interface SelfReviewJobInputs {
  planContent?: string;
  acceptanceCriteria?: string[];
  preferredBaseBranch?: string | null;
  taskText?: string;
}

/** Collaborators of {@link runSelfReviewForJob}; tests replace them. */
export interface PanelOnceDeps {
  /** Newest payload of one event type, or null. Throws when it cannot be read. */
  latest(
    eventType: TimelineEventType,
    correlationId: string,
  ): Promise<Record<string, unknown> | null>;
  append(
    eventType: TimelineEventType,
    correlationId: string,
    payload: Record<string, unknown>,
  ): Promise<void>;
  /** Line-numbered diff text of the task branch. */
  loadDiff(worktreePath: string, baseBranch?: string | null): Promise<string>;
  isOff(): Promise<boolean>;
  /** Past review findings related to the task (task 1586); [] when none. */
  loadPastViewpoints(taskId: number, planContent?: string): Promise<string[]>;
  callModel?: PanelModelCall;
  memberTimeoutMs?: number;
  aggregateTimeoutMs?: number;
}

// NOTE: memory/timeline is loaded lazily, as in self-check-record.ts.
const defaultDeps: PanelOnceDeps = {
  latest: async (eventType, correlationId) => {
    const { queryEvents } = await import('../../memory/timeline');
    const { events } = await queryEvents({ eventType, correlationId, limit: 1 });
    return (events[0]?.payload as Record<string, unknown> | undefined) ?? null;
  },
  append: async (eventType, correlationId, payload) => {
    const { appendEvent } = await import('../../memory/timeline');
    await appendEvent({ eventType, actorType: 'system', correlationId, payload });
  },
  loadDiff: async (worktreePath, baseBranch) => {
    const { getDiff } =
      await import('../../agents/orchestrator/git-operations/core/diff-structured');
    const { buildJuryDiffText } = await import('../../agents/verification/jury-diff-text');
    const files = await getDiff(worktreePath, undefined, baseBranch ?? undefined);
    return buildJuryDiffText(
      files.map((f) => ({ ...f, patch: f.patch ? annotatePatchLines(f.patch) : f.patch })),
    );
  },
  isOff: async () => {
    const { getAuxAiMode } = await import('../../../utils/ai-client');
    return getAuxAiMode() === 'off';
  },
  loadPastViewpoints: async (taskId, planContent) => {
    const { loadPastViewpoints } = await import('../../self-improvement/review-viewpoints');
    return loadPastViewpoints(taskId, planContent);
  },
};

type Outcome = Omit<SelfReviewResult, 'model' | 'scenarioRows'>;

const none = (status: SelfReviewResult['status'], error?: string): Outcome => ({
  status,
  findings: [],
  ...(error ? { error } : {}),
});

/** Split the stored findings by whether their file still has the recorded hash. */
async function carryOver(
  taskId: number,
  worktreePath: string,
  findings: SelfReviewFinding[],
  deps: PanelOnceDeps,
): Promise<Outcome> {
  const open: SelfReviewFinding[] = [];
  const resolved: string[] = [];
  for (const finding of findings) {
    const now =
      finding.file && finding.fileHash ? await readFileState(worktreePath, finding.file) : null;
    const changed =
      now?.state === 'missing' || (now?.state === 'ok' && now.hash !== finding.fileHash);
    if (changed) resolved.push(finding.key);
    else open.push(finding);
  }
  const next = { resolvedKeys: resolved.sort(), openKeys: open.map((f) => f.key).sort() };
  const id = panelCorrelationId(taskId);
  try {
    const last = await deps.latest(PANEL_EVENTS.resolution, id);
    // With no record yet, the stored state is "everything open".
    const before = {
      resolvedKeys: (last?.resolvedKeys as string[] | undefined) ?? [],
      openKeys: (last?.openKeys as string[] | undefined) ?? findings.map((f) => f.key).sort(),
    };
    if (JSON.stringify(before) !== JSON.stringify(next)) {
      await deps.append(PANEL_EVENTS.resolution, id, { taskId, ...next });
    }
  } catch (err) {
    log.warn({ err, taskId }, '[self-review] resolution not recorded — findings unchanged');
  }
  return { status: 'ok', findings: open };
}

async function runOnce(
  taskId: number,
  worktreePath: string,
  inputs: SelfReviewJobInputs,
  deps: PanelOnceDeps,
  pastViewpoints: Promise<string[]>,
): Promise<Outcome> {
  const id = panelCorrelationId(taskId);
  let claimed: Record<string, unknown> | null;
  let finished: Record<string, unknown> | null;
  try {
    claimed = await deps.latest(PANEL_EVENTS.claimed, id);
    finished = await deps.latest(PANEL_EVENTS.finished, id);
    if (finished && !Array.isArray(finished.findings)) throw new Error('malformed panel record');
  } catch (err) {
    log.warn({ err, taskId }, '[self-review] panel records could not be read');
    return none('carry_unavailable');
  }
  if (finished) {
    const status = finished.status as SelfReviewResult['status'];
    if (status !== 'ok') return none(status, finished.error as string | undefined);
    return carryOver(taskId, worktreePath, finished.findings as SelfReviewFinding[], deps);
  }
  if (claimed) return none('panel_consumed');

  if (await deps.isOff()) return none('off');
  let diffText = '';
  try {
    diffText = await deps.loadDiff(worktreePath, inputs.preferredBaseBranch);
  } catch (err) {
    log.warn({ err, taskId }, '[self-review] diff could not be loaded');
  }
  if (!diffText.trim()) return none('no_diff');

  // NOTE: Claimed before any model starts — a crash here costs the one run,
  // whereas claiming afterwards would let a restart start a second panel.
  try {
    await deps.append(PANEL_EVENTS.claimed, id, { taskId, claimedAt: new Date().toISOString() });
  } catch (err) {
    log.warn({ err, taskId }, '[self-review] claim not saved — no model started');
    return none('save_failed');
  }
  const outcome = await runSelfReviewPanel(
    {
      taskTitle: (inputs.taskText ?? '').split('\n')[0] ?? '',
      planContent: inputs.planContent,
      acceptanceCriteria: inputs.acceptanceCriteria ?? [],
      diffText,
      worktreePath,
      pastViewpoints: await pastViewpoints,
    },
    deps,
  );
  // Handed out only once stored, so a finding never disappears on the next run.
  try {
    await deps.append(PANEL_EVENTS.finished, id, { taskId, ...outcome });
  } catch (err) {
    log.warn({ err, taskId }, '[self-review] panel result not saved — findings withheld');
    return none('save_failed');
  }
  return outcome.status === 'ok'
    ? { status: 'ok', findings: outcome.findings }
    : none(outcome.status, outcome.error);
}

// One backend process: concurrent jobs of a task share one run (and one claim).
const inFlight = new Map<number, Promise<Outcome>>();

/**
 * The self-review of one verification job: the panel on the task's first run,
 * the carried-over findings afterwards. Never throws.
 *
 * @param taskId - Task / タスクID
 * @param worktreePath - Task worktree / タスクの worktree
 * @param inputs - The job's cache inputs / ジョブの入力
 * @param deps - Collaborator overrides / 協調オブジェクトの差し替え
 * @returns The outcome with scenario rows from the current criteria / 結果と場面の行
 */
export async function runSelfReviewForJob(
  taskId: number,
  worktreePath: string,
  inputs: SelfReviewJobInputs,
  deps: Partial<PanelOnceDeps> = {},
): Promise<SelfReviewResult> {
  const merged = { ...defaultDeps, ...deps };
  // Started here, awaited later: nothing may yield before the in-flight check below.
  const pastViewpoints = merged
    .loadPastViewpoints(taskId, inputs.planContent)
    .catch((): string[] => []);
  let running = inFlight.get(taskId);
  if (!running) {
    running = runOnce(taskId, worktreePath, inputs, merged, pastViewpoints)
      .catch((err: unknown) => {
        log.warn({ err, taskId }, '[self-review] failed — recorded, job goes on');
        return none(
          'model_failed',
          (err instanceof Error ? err.message : String(err)).slice(0, 400),
        );
      })
      .finally(() => inFlight.delete(taskId));
    inFlight.set(taskId, running);
  }
  const outcome = await running;
  const past = await pastViewpoints;
  return {
    model: SELF_REVIEW_MODEL,
    scenarioRows: buildScenarioRows(inputs.acceptanceCriteria ?? []),
    ...(past.length > 0 ? { pastViewpoints: past } : {}),
    ...outcome,
  };
}
