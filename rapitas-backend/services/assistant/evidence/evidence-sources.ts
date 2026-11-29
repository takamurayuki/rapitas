/**
 * evidence-sources
 *
 * Non-knowledge evidence for ラピ's decisions (task 1606): past decisions
 * (DecisionLog, D-), past answers (question transitions + the answer body
 * recovered from question.md versions, A-), bounces of similar tasks
 * (verify_repair / ci_repair reasons and the task's outcome, T-) and episodes
 * (EpisodeMemory, E-). Each reads at most SOURCE_ROW_CAP rows, honours `asOf`
 * / `excludeTransitionId`, and scores rows with the bigram lexical scorer.
 * NOT responsible for selection (evidence-relevance.ts) or knowledge rows.
 */
import { prisma } from '../../../config/database';
import {
  buildLexicalIndex,
  prepareLexicalQuery,
  scoreDocument,
  toBigramCodes,
} from '../../memory/recall/lexical-index';
import { locateAnswers } from '../../supervision/question-answer-locator';
import { readQuestionMetadata } from '../../workflow/question-kind-resolver';
import { nonVectorRelevance } from './evidence-relevance';
import { REF_PREFIX, type EvidenceItem, type EvidenceSource } from './evidence-types';

/** Max rows read per source per decision. */
export const SOURCE_ROW_CAP = 500;
const ANSWER_CAUSES = ['question_resolved', 'intake_question_answered'];
const BOUNCE_CAUSES = ['verify_repair', 'ci_repair'];

/** What the non-knowledge sources are scored against. */
export interface SourceQuery {
  text: string;
  themeId?: number | null;
  taskId?: number | null;
  asOf?: Date;
  excludeTransitionId?: number;
}

interface Doc {
  id: number;
  title: string;
  body: string;
  /** Text the lexical score is computed on. */
  scoreText: string;
  at: Date;
  matchedFacetTypes: number;
}

const before = (asOf?: Date) => (asOf ? { createdAt: { lt: asOf } } : {});

/**
 * Score documents against the query with the KB's bigram / idf scorer.
 *
 * @param query - Decision text. / 判断対象の文
 * @param docs - id + text. / 文書
 * @returns id → coverage 0..1. / スコア
 */
export function scoreTexts(
  query: string,
  docs: { id: number; text: string }[],
): Map<number, number> {
  const out = new Map<number, number>();
  const q = toBigramCodes(prepareLexicalQuery(query));
  if (q.length === 0 || docs.length === 0) return out;
  const index = buildLexicalIndex(
    docs.map((d) => ({
      id: d.id,
      title: d.text.slice(0, 200),
      content: d.text.slice(200),
      forgettingStage: 'active',
      validationStatus: 'pending',
      themeId: null,
      category: 'general',
    })),
  );
  for (const doc of index.docs)
    out.set(doc.id, scoreDocument(q, doc.codes, index.idf, index.unseenIdf));
  return out;
}

function toItems(source: EvidenceSource, query: string, docs: Doc[]): EvidenceItem[] {
  const scores = scoreTexts(
    query,
    docs.map((d) => ({ id: d.id, text: d.scoreText })),
  );
  return docs.map((d) => {
    const lexicalScore = scores.get(d.id) ?? 0;
    return {
      ref: `${REF_PREFIX[source]}-${d.id}`,
      source,
      id: d.id,
      title: d.title,
      body: d.body,
      at: d.at,
      channel: lexicalScore > 0 ? 'lexical' : 'none',
      ...nonVectorRelevance({ lexicalScore, matchedFacetTypes: d.matchedFacetTypes }),
    };
  });
}

function facetCount(q: SourceQuery, themeId: number | null, taskId: number | null): number {
  let n = 0;
  if (q.themeId != null && themeId === q.themeId) n += 1;
  if (q.taskId != null && taskId === q.taskId) n += 1;
  return n;
}

/**
 * Past decisions (DecisionLog) as D- items.
 *
 * @param q - Query. / 判断対象
 * @returns Scored items. / 根拠の候補
 */
export async function fetchDecisionItems(q: SourceQuery): Promise<EvidenceItem[]> {
  const rows = await prisma.decisionLog.findMany({
    where: { ...before(q.asOf), status: { not: 'archived' } },
    select: {
      id: true,
      decision: true,
      context: true,
      rationale: true,
      actualOutcome: true,
      calibration: true,
      themeId: true,
      taskId: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'desc' },
    take: SOURCE_ROW_CAP,
  });
  return toItems(
    'decision',
    q.text,
    rows.map((r) => {
      const outcome = r.actualOutcome ? ` / 結果: ${r.actualOutcome}（${r.calibration}）` : '';
      return {
        id: r.id,
        title: r.decision,
        body: `${r.rationale ?? r.context}${outcome}`,
        scoreText: `${r.decision}\n${r.context} ${r.rationale ?? ''}`,
        at: r.createdAt,
        matchedFacetTypes: facetCount(q, r.themeId, r.taskId),
      };
    }),
  );
}

async function taskInfo(ids: number[]) {
  if (ids.length === 0)
    return new Map<
      number,
      { title: string; themeId: number | null; status: string; workflowStatus: string | null }
    >();
  const rows = await prisma.task.findMany({
    where: { id: { in: ids } },
    select: { id: true, title: true, themeId: true, status: true, workflowStatus: true },
  });
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * Past answers as A- items: the answer body is recovered from question.md
 * versions; the transition being reproduced is excluded.
 *
 * @param q - Query. / 判断対象
 * @returns Scored items. / 根拠の候補
 */
export async function fetchAnswerItems(q: SourceQuery): Promise<EvidenceItem[]> {
  const rows = await prisma.workflowTransition.findMany({
    where: {
      cause: { in: ANSWER_CAUSES },
      ...before(q.asOf),
      ...(q.excludeTransitionId != null ? { id: { not: q.excludeTransitionId } } : {}),
    },
    select: { id: true, taskId: true, createdAt: true, metadata: true },
    orderBy: { createdAt: 'desc' },
    take: SOURCE_ROW_CAP,
  });
  const taskIds = [...new Set(rows.map((r) => r.taskId))];
  const [versions, currents, tasks] = await Promise.all([
    prisma.workflowFileVersion.findMany({
      where: { taskId: { in: taskIds }, fileType: 'question' },
      select: { taskId: true, content: true, archivedAt: true },
    }),
    prisma.workflowFile.findMany({
      where: { taskId: { in: taskIds }, fileType: 'question' },
      select: { taskId: true, content: true },
    }),
    taskInfo(taskIds),
  ]);
  const docs: Doc[] = [];
  for (const taskId of taskIds) {
    const mine = rows.filter((r) => r.taskId === taskId);
    // NOTE: with asOf, versions archived after it are invisible, and the
    // current file is not used (it may contain later answers).
    const v = versions.filter((x) => x.taskId === taskId && (!q.asOf || x.archivedAt < q.asOf));
    const current = q.asOf ? null : (currents.find((x) => x.taskId === taskId)?.content ?? null);
    const located = locateAnswers(
      v,
      current,
      mine.map((r) => ({ id: r.id, at: r.createdAt })),
    );
    const task = tasks.get(taskId);
    for (const r of mine) {
      const sel = readQuestionMetadata(r.metadata).selections;
      const keys = Array.isArray(sel)
        ? sel
            .map(
              (s) =>
                `${(s as Record<string, unknown>).questionId}=${(s as Record<string, unknown>).selectedKey}`,
            )
            .join(' ')
        : '';
      const found = located.get(r.id);
      const answer = found?.answerText?.trim() || keys || '（回答本文を復元できない）';
      docs.push({
        id: r.id,
        title: `タスク#${taskId}「${task?.title ?? ''}」の質問への回答`,
        body: keys && found?.answerText ? `${keys} ${answer}` : answer,
        scoreText: `${task?.title ?? ''}\n${(found?.questionBefore ?? '').slice(-1500)} ${answer}`,
        at: r.createdAt,
        matchedFacetTypes: facetCount(q, task?.themeId ?? null, taskId),
      });
    }
  }
  return toItems('answer', q.text, docs);
}

/**
 * Bounces of OTHER tasks (verify_repair / ci_repair reasons + outcome) as T-
 * items, one per task.
 *
 * @param q - Query. / 判断対象
 * @returns Scored items. / 根拠の候補
 */
export async function fetchSimilarTaskItems(q: SourceQuery): Promise<EvidenceItem[]> {
  const rows = await prisma.workflowTransition.findMany({
    where: {
      cause: { in: BOUNCE_CAUSES },
      ...before(q.asOf),
      ...(q.taskId != null ? { taskId: { not: q.taskId } } : {}),
    },
    select: { taskId: true, cause: true, createdAt: true, metadata: true },
    orderBy: { createdAt: 'desc' },
    take: SOURCE_ROW_CAP,
  });
  const byTask = new Map<number, typeof rows>();
  for (const r of rows) byTask.set(r.taskId, [...(byTask.get(r.taskId) ?? []), r]);
  const tasks = await taskInfo([...byTask.keys()]);
  const docs: Doc[] = [...byTask].map(([taskId, list]) => {
    const reasons = list
      .map((r) => readQuestionMetadata(r.metadata).reason)
      .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
      .map((x) => x.trim().slice(0, 200));
    const t = tasks.get(taskId);
    const outcome = t ? `${t.status}${t.workflowStatus ? `/${t.workflowStatus}` : ''}` : '不明';
    return {
      id: taskId,
      title: t?.title ?? `タスク#${taskId}`,
      body: `差し戻し ${list.length} 回: ${reasons.join(' / ') || '理由の記録なし'} / 結果: ${outcome}`,
      scoreText: `${t?.title ?? ''}\n${reasons.join(' ')}`,
      at: list[0].createdAt,
      matchedFacetTypes: q.themeId != null && t?.themeId === q.themeId ? 1 : 0,
    };
  });
  return toItems('task', q.text, docs);
}

/**
 * Episodes (EpisodeMemory) as E- items. Theme lives inside a JSON string, so
 * no structural component is used.
 *
 * @param q - Query. / 判断対象
 * @returns Scored items. / 根拠の候補
 */
export async function fetchEpisodeItems(q: SourceQuery): Promise<EvidenceItem[]> {
  const rows = await prisma.episodeMemory.findMany({
    where: before(q.asOf),
    select: { id: true, phase: true, content: true, outcome: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
    take: SOURCE_ROW_CAP,
  });
  return toItems(
    'episode',
    q.text,
    rows.map((r) => ({
      id: r.id,
      title: `${r.phase}${r.outcome ? `（${r.outcome}）` : ''}`,
      body: r.content,
      scoreText: r.content,
      at: r.createdAt,
      matchedFacetTypes: 0,
    })),
  );
}
