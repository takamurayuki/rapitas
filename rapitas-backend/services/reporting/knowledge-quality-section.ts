/**
 * knowledge-quality-section
 *
 * The daily report's knowledge-quality section (task 1653): active count,
 * similar-entry clusters, the stale share, confidence moves of the nightly
 * reconsolidation and the latest saved recall eval (task 1606), plus the writer
 * of that eval value. Not responsible for changing any knowledge entry.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import type { TimelineEventType } from '../memory/types';
import type { EvalRun } from '../memory/recall/recall-eval-runner';
import { findMergeClusters } from '../memory/sleep/similar-merge-cluster';
import {
  OUTCOME_TRIGGER_PREFIX,
  envPositiveInt,
  isUnchangedOutcomeText,
  loadMergeCandidates,
  parseOutcomeTrigger,
  readSleepLimits,
} from '../memory/sleep/sleep-config';
import { localDateStamp } from './daily-report-core';

const log = createLogger('reporting:knowledge-quality');

/** Timeline event type of one saved recall-eval value. */
export const KNOWLEDGE_RECALL_EVAL_EVENT: TimelineEventType = 'knowledge_recall_eval';

// NOTE: equals SWITCH_METHOD in recall-eval-scoring (the production retrieval);
// not imported so this module does not load the scoring's dependencies.
const RECALL_METHOD = 'hybrid';

/** Saved recall-eval value as read back for the report. */
export interface RecallEvalValue {
  hitAt5: number;
  model: string;
  cases: number;
  recordedAt: string;
}

/** Five metrics; null means the lookup failed. */
export interface KnowledgeQualitySummary {
  active: number | null;
  /** 'timeout' when the deadline passed, so a partial count is never shown. */
  clusters: number | 'timeout' | null;
  stale: { stale: number; total: number } | null;
  reconsolidation: { up: number; down: number; unchanged: number } | null;
  /** 'none' when no value has been saved yet. */
  recallEval: RecallEvalValue | 'none' | null;
}

async function safe<T>(label: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    log.warn({ err, metric: label }, '[daily-report] Knowledge quality lookup failed');
    return null;
  }
}

/** Count clusters as the nightly merge would, without its per-night cap. */
async function countClusters(now: Date): Promise<number | 'timeout'> {
  // Started before the candidate query, so loading counts against the deadline.
  const deadline = Date.now() + envPositiveInt('RAPITAS_KB_QUALITY_CLUSTER_MAX_MS', 30_000);
  const eligible = await loadMergeCandidates(prisma, now);
  if (eligible.length === 0) return 0;
  // Lazy: importing the section must not open the vector index.
  const { getEmbeddingsByIds } = await import('../memory/rag/vector-index');
  const vectors = getEmbeddingsByIds(eligible.map((c) => c.id));
  const clusters = await findMergeClusters(
    eligible,
    vectors,
    readSleepLimits().mergeMinSim,
    Number.POSITIVE_INFINITY,
    deadline,
  );
  // findMergeClusters returns what it has at the deadline; that is not a total.
  return Date.now() >= deadline ? 'timeout' : clusters.length;
}

async function countReconsolidation(
  since: Date,
  until: Date,
): Promise<{ up: number; down: number; unchanged: number }> {
  const rows = await prisma.knowledgeReconsolidation.findMany({
    where: {
      createdAt: { gte: since, lte: until },
      triggerSource: { startsWith: OUTCOME_TRIGGER_PREFIX },
    },
    select: { triggerSource: true, predictionError: true },
  });
  const out = { up: 0, down: 0, unchanged: 0 };
  for (const r of rows) {
    const t = parseOutcomeTrigger(r.triggerSource);
    if (!t) continue;
    if (isUnchangedOutcomeText(r.predictionError)) out.unchanged++;
    // A class row only ever moves toward its own sign (later rows add the difference).
    else if (t.cls === 'completed') out.up++;
    else out.down++;
  }
  return out;
}

function parseEvalPayload(raw: string): Omit<RecallEvalValue, 'recordedAt'> | null {
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    const { hitAt5, model, cases } = p;
    if (p.schemaVersion !== 1 || typeof model !== 'string') return null;
    if (typeof hitAt5 !== 'number' || !(hitAt5 >= 0 && hitAt5 <= 1)) return null;
    if (typeof cases !== 'number' || !Number.isInteger(cases) || cases < 1) return null;
    return { hitAt5, model, cases };
  } catch {
    return null;
  }
}

async function readLatestRecallEval(): Promise<RecallEvalValue | 'none'> {
  const event = await prisma.timelineEvent.findFirst({
    where: { eventType: KNOWLEDGE_RECALL_EVAL_EVENT },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { payload: true, createdAt: true },
  });
  if (!event) return 'none';
  const value = parseEvalPayload(event.payload);
  if (!value) throw new Error('invalid knowledge_recall_eval payload');
  return { ...value, recordedAt: event.createdAt.toISOString() };
}

/**
 * Read the five metrics. Each lookup fails on its own, so one broken source
 * never hides the others; never throws.
 *
 * @param since - Window start (reconsolidation rows) / 窓の開始
 * @param until - Window end and reference time / 窓の終了・基準時刻
 * @returns Summary / 集計
 */
export async function loadKnowledgeQualitySummary(
  since: Date,
  until: Date,
): Promise<KnowledgeQualitySummary> {
  const notArchived = { forgettingStage: { not: 'archived' } };
  return {
    active: await safe('active', () =>
      prisma.knowledgeEntry.count({ where: { forgettingStage: 'active' } }),
    ),
    clusters: await safe('clusters', () => countClusters(until)),
    stale: await safe('stale', async () => ({
      stale: await prisma.knowledgeEntry.count({
        where: { ...notArchived, validationStatus: 'stale' },
      }),
      total: await prisma.knowledgeEntry.count({ where: notArchived }),
    })),
    reconsolidation: await safe('reconsolidation', () => countReconsolidation(since, until)),
    recallEval: await safe('recallEval', readLatestRecallEval),
  };
}

const FAILED = '取得できませんでした';

/**
 * Render the section as a two-column table.
 *
 * @param s - Summary / 集計
 * @returns Markdown section / Markdown の節
 */
export function formatKnowledgeQualitySection(s: KnowledgeQualitySummary): string {
  const clusters =
    s.clusters === null ? FAILED : s.clusters === 'timeout' ? '計測できず' : `${s.clusters}束`;
  const stale = !s.stale
    ? FAILED
    : s.stale.total === 0
      ? '対象なし'
      : `${((s.stale.stale / s.stale.total) * 100).toFixed(1)}%（${s.stale.stale}/${s.stale.total}件）`;
  const r = s.reconsolidation;
  const recon = r
    ? `上がった ${r.up}件、下がった ${r.down}件（変化なし ${r.unchanged}件は含まない）`
    : FAILED;
  const e = s.recallEval;
  const recall =
    e === null
      ? FAILED
      : e === 'none'
        ? '未計測'
        : `hit@5 ${e.hitAt5.toFixed(3)}（${localDateStamp(new Date(e.recordedAt))}、モデル ${e.model}、質問 ${e.cases}件）`;
  return [
    '## 知識の質',
    '',
    '| 指標 | 値 |',
    '| --- | --- |',
    `| active の知識 | ${s.active === null ? FAILED : `${s.active}件`} |`,
    `| 似た知識の束 | ${clusters} |`,
    `| 古い印の割合（archived 以外） | ${stale} |`,
    `| 再固定（直近24時間） | ${recon} |`,
    `| 想起の評価（1606） | ${recall} |`,
  ].join('\n');
}

/**
 * Append the section to a (possibly AI-polished) report body.
 *
 * @param body - Report Markdown / レポート本文
 * @param s - Summary / 集計
 * @returns Body plus the section / 節を足した本文
 */
export function appendKnowledgeQualitySection(body: string, s: KnowledgeQualitySummary): string {
  return `${body.trimEnd()}\n\n${formatKnowledgeQualitySection(s)}`;
}

/**
 * Save the configured model's hybrid hit@5 from a recall-eval run so the daily
 * report can show it. Writes nothing for a run that did not measure it, so a
 * meaningless 0 never becomes the latest value.
 *
 * @param run - Eval results and failed models / 評価結果
 * @param baseline - Configured embedding model / 現行の埋め込みモデル
 * @returns Whether a value was saved, with the reason when not / 保存の有無と理由
 * @throws {Error} When the DB write fails / 保存に失敗した場合
 */
export async function recordKnowledgeRecallEval(
  run: Pick<EvalRun, 'results' | 'failedModels'>,
  baseline: string,
): Promise<{ recorded: true } | { recorded: false; reason: string }> {
  if (run.failedModels.some((f) => f.model === baseline)) {
    return { recorded: false, reason: `model ${baseline} failed` };
  }
  const row = run.results.find((r) => r.model === baseline && r.method === RECALL_METHOD);
  if (!row) return { recorded: false, reason: `no ${RECALL_METHOD} row for ${baseline}` };
  if (row.cases < 1) return { recorded: false, reason: 'no question with a gold set' };
  await prisma.timelineEvent.create({
    data: {
      eventType: KNOWLEDGE_RECALL_EVAL_EVENT,
      actorType: 'system',
      payload: JSON.stringify({
        schemaVersion: 1,
        model: baseline,
        method: RECALL_METHOD,
        hitAt5: row.hitAt5,
        mrr: row.mrr,
        cases: row.cases,
      }),
    },
  });
  return { recorded: true };
}
