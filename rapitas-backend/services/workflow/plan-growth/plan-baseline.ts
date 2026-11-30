/**
 * Plan Baseline
 *
 * Records the baseline of a task's plan (the first approved version), the files
 * a growth was allowed to add, and the purpose judgements, and reads them back
 * together with the carve-outs (task 1622). Judging growth is
 * plan-growth-judge.ts; carving it out is plan-carve-out.ts.
 *
 * NOTE: TimelineEvent, not WorkflowTransition, for the records that are not a
 * state change — readers take the latest transition as the task's state
 * (plan-version-record.ts explains the same choice).
 */
import { createHash } from 'node:crypto';
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import { CARVE_OUT_CAUSE } from '../plan-decision/decision-timeline';
import { extractPlanDeclaredFiles } from '../plan-declared-files';
import { normalizeFitPath } from '../task-fit/auto-split/task-fit-measure';
import { measurePlanVersionMetrics } from './plan-metrics';
import { PLAN_VERSION_EVENT, listPlanVersions } from './plan-version-record';

const log = createLogger('plan-baseline');

/** Timeline event types of the growth records. */
export const PLAN_GROWTH_EVENTS = {
  baseline: 'plan_growth_baseline',
  allowed: 'plan_growth_allowed',
  judged: 'plan_growth_judged',
  settled: 'plan_growth_carve_settled',
} as const;

/** Who approved the version that became the baseline. */
export type BaselineApprover = 'auto' | 'runner' | 'ui' | 'operator';

/** The recorded baseline. */
export interface PlanBaseline {
  sha256: string;
  /** Recorded plan version with the same sha256, or null when none was recorded. */
  version: number | null;
  files: string[];
  declaredFileCount: number;
  checklistItemCount: number;
  groupCount: number;
  estimatedChangedLines: number | null;
  approvedBy: BaselineApprover;
}

/** Purpose verdict recorded per plan sha256. */
export interface RecordedJudgement {
  verdict: 'purpose_defect' | 'not_purpose_defect' | 'unknown';
  reason: string;
}

/** One carve-out transition. */
export interface CarveOutRecord {
  seq: number;
  newFiles: string[];
  addedFiles: string[];
}

/** Everything the gate reads. */
export interface GrowthState {
  baseline: PlanBaseline | null;
  allowedFiles: string[];
  judged: Map<string, RecordedJudgement>;
  /** sha256 of each version recorded after the baseline, oldest first. */
  versionShasAfterBaseline: string[];
  carveOuts: CarveOutRecord[];
  settledSeqs: Set<number>;
}

const correlationOf = (taskId: number) => `task_${taskId}`;

/**
 * sha256 of a plan.
 *
 * @param content - plan.md text / plan.md の内容
 * @returns hex digest / 16進ダイジェスト
 */
export function planSha(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * The plan's declared files, normalised, unique, directories excluded — the
 * same set plan-metrics counts.
 *
 * @param content - plan.md text / plan.md の内容
 * @returns Declared files / 宣言ファイル
 */
export function planFilesOf(content: string): string[] {
  return [
    ...new Set(
      extractPlanDeclaredFiles(content)
        .filter((p) => !p.endsWith('/'))
        .map(normalizeFitPath)
        .filter(Boolean),
    ),
  ];
}

function parse<T>(raw: string | null | undefined): T | null {
  try {
    const v = JSON.parse(raw ?? '') as unknown;
    return v && typeof v === 'object' ? (v as T) : null;
  } catch {
    return null;
  }
}

async function writeEvent(taskId: number, eventType: string, payload: unknown): Promise<void> {
  await prisma.timelineEvent.create({
    data: {
      eventType,
      actorType: 'system',
      correlationId: correlationOf(taskId),
      payload: JSON.stringify(payload),
    },
  });
}

/**
 * Record the baseline unless one exists. Never throws: a lost baseline only
 * means the next approved version becomes the baseline (decision d5).
 *
 * @param taskId - Task / 対象タスク
 * @param content - The approved plan.md text / 承認した plan.md
 * @param approvedBy - Who approved / 承認者
 * @returns True when a baseline row was written / 書いたら true
 */
export async function recordPlanBaseline(
  taskId: number,
  content: string,
  approvedBy: BaselineApprover,
): Promise<boolean> {
  try {
    const existing = await prisma.timelineEvent.findFirst({
      where: { eventType: PLAN_GROWTH_EVENTS.baseline, correlationId: correlationOf(taskId) },
      select: { id: true },
    });
    if (existing) return false;
    const sha256 = planSha(content);
    const versions = await listPlanVersions(taskId);
    const version = versions.filter((v) => v.sha256 === sha256).pop()?.version ?? null;
    const m = measurePlanVersionMetrics(content);
    const baseline: PlanBaseline = {
      sha256,
      version,
      files: planFilesOf(content),
      declaredFileCount: m.declaredFileCount,
      checklistItemCount: m.checklistItemCount,
      groupCount: m.subsystemCount,
      estimatedChangedLines: m.estimatedChangedLines,
      approvedBy,
    };
    await writeEvent(taskId, PLAN_GROWTH_EVENTS.baseline, baseline);
    return true;
  } catch (err) {
    log.warn({ err, taskId }, '[plan-baseline] could not record the baseline');
    return false;
  }
}

/**
 * Record files a growth was allowed to add, so they are never carved later (d1).
 *
 * @param taskId - Task / 対象タスク
 * @param entry - sha256, files, basis and reason / 許可の内容
 */
export async function recordGrowthAllowed(
  taskId: number,
  entry: { sha256: string; files: string[]; basis: string; reason: string },
): Promise<void> {
  await writeEvent(taskId, PLAN_GROWTH_EVENTS.allowed, entry).catch((err: unknown) => {
    log.warn({ err, taskId }, '[plan-baseline] could not record the allowance');
  });
}

/**
 * Record one purpose judgement, reused for the same plan sha256.
 *
 * @param taskId - Task / 対象タスク
 * @param entry - sha256, verdict, reason and the judged files / 判定
 */
export async function recordGrowthJudged(
  taskId: number,
  entry: { sha256: string; addedFiles: string[] } & RecordedJudgement,
): Promise<void> {
  await writeEvent(taskId, PLAN_GROWTH_EVENTS.judged, entry).catch((err: unknown) => {
    log.warn({ err, taskId }, '[plan-baseline] could not record the judgement');
  });
}

/**
 * Read the growth records of a task.
 *
 * @param taskId - Task / 対象タスク
 * @returns The state / 記録
 * @throws When the database cannot be read — the caller holds the approval (d6) / 読み取り失敗
 */
export async function readGrowthState(taskId: number): Promise<GrowthState> {
  const correlationId = correlationOf(taskId);
  const events = await prisma.timelineEvent.findMany({
    where: {
      correlationId,
      eventType: { in: [...Object.values(PLAN_GROWTH_EVENTS), PLAN_VERSION_EVENT] },
    },
    orderBy: { id: 'asc' },
    select: { id: true, eventType: true, payload: true },
  });
  const carves = await prisma.workflowTransition.findMany({
    where: { taskId, cause: CARVE_OUT_CAUSE },
    orderBy: { id: 'asc' },
    select: { metadata: true },
  });
  const baselineRow = events.find((e) => e.eventType === PLAN_GROWTH_EVENTS.baseline);
  const baseline = baselineRow ? parse<PlanBaseline>(baselineRow.payload) : null;
  const allowed = new Set<string>();
  const judged = new Map<string, RecordedJudgement>();
  const settledSeqs = new Set<number>();
  const versionShasAfterBaseline: string[] = [];
  for (const e of events) {
    const p = parse<Record<string, unknown>>(e.payload) ?? {};
    if (e.eventType === PLAN_GROWTH_EVENTS.allowed && Array.isArray(p.files)) {
      for (const f of p.files) if (typeof f === 'string') allowed.add(f);
    } else if (e.eventType === PLAN_GROWTH_EVENTS.judged && typeof p.sha256 === 'string') {
      judged.set(p.sha256, p as unknown as RecordedJudgement);
    } else if (e.eventType === PLAN_GROWTH_EVENTS.settled && typeof p.seq === 'number') {
      settledSeqs.add(p.seq);
    } else if (
      e.eventType === PLAN_VERSION_EVENT &&
      baselineRow &&
      e.id > baselineRow.id &&
      typeof p.sha256 === 'string'
    ) {
      versionShasAfterBaseline.push(p.sha256);
    }
  }
  const carveOuts = carves
    .map((c) => parse<CarveOutRecord>(c.metadata))
    .filter((c): c is CarveOutRecord => c != null && typeof c.seq === 'number')
    .map((c) => ({
      seq: c.seq,
      newFiles: Array.isArray(c.newFiles) ? c.newFiles : [],
      addedFiles: Array.isArray(c.addedFiles) ? c.addedFiles : [],
    }));
  return {
    baseline: baseline && Array.isArray(baseline.files) ? baseline : null,
    allowedFiles: [...allowed],
    judged,
    versionShasAfterBaseline,
    carveOuts,
    settledSeqs,
  };
}
