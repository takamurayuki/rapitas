/**
 * SupervisorDraft
 *
 * A task draft at the grain the outside supervisor files at: the request
 * quoted as the purpose, the background with the numbers and task ids behind
 * it, what to do, what is out of scope, the cautions (protected paths,
 * schema), and completion criteria that always say how far to test and that
 * long files are split. With it come similar tasks and a dependency and
 * priority proposal, each with the reason it was proposed.
 *
 * The facts come from the database, not the model, so a task number in the
 * background is one that exists. Writes nothing: the card is confirmed first.
 */
import { bigramSimilarity } from '../memory/text-similarity';
import { BOUNCE_NUMERATOR_CAUSES } from './status/bounce-rate';
import { HOLD_LOOKBACK_MS, OVERLAP_EVENTS, describeHolds, holdLine } from './status/status-hold';
import { taskIdsIn } from './status/status-intent';
import type { StatusSource } from './status/status-source';
import { MAX_CRITERIA } from './criteria-text';

// NOTE: the same wording as this repository's own task criteria (task 1590):
// "the changed files' tests and the tests that import them", compared once
// against the old code, never a whole directory. Kept as one criterion so the
// jury can check it.
export const TEST_SCOPE_CRITERION =
  '変更したファイルのテストと、変更したファイルを直接 import しているテストファイルが通る。比較は、そのうち変更前からあるテストファイルを変更前のコードで1回だけ実行して行い、ディレクトリ全体は実行しない';

/** The file-size rule (COMPONENT_SPLITTING_POLICY.md) as a criterion. */
export const SPLIT_CRITERION =
  '300行（テストは500行）を超えるファイルに触るときは、その行数以内に収まるように分割する';

/** Criteria every supervisor-grade draft carries, in this order. */
export const FIXED_CRITERIA = [TEST_SCOPE_CRITERION, SPLIT_CRITERION] as const;

/**
 * Bigram-Jaccard score above which a task is shown as similar. Titles of the
 * same request in other words score around 0.4–0.6; unrelated Japanese
 * titles stay under 0.2, so 0.35 keeps paraphrases and drops coincidences.
 */
export const SIMILAR_MIN = 0.35;
const MAX_SIMILAR = 3;
const SIMILAR_LOOKBACK_DAYS = 90;
const DAY_MS = 86_400_000;

/** Paths the anti-tampering gate protects, and the schema directory. */
const PROTECTED = [
  'services/agents/verification/',
  'services/workflow/completion-gate',
  'services/workflow/phase-output-validator',
  'services/workflow/verify-self-repair',
  'services/workflow/phase-critic',
  '.github/workflows/',
  '.husky/',
  'scripts/pre-commit-check',
  'scripts/auto-fix-commit',
  'scripts/primary-guard-hook',
];
const BASE_CAUTION = '保護パスと prisma/schema/ に触れる場合は、計画に明記する';
const FILE_RE = /[\w./-]+\.(?:tsx?|jsx?|cjs|mjs|json|md|rs|prisma|ya?ml)\b/g;

export interface SupervisorDraftInput {
  text: string;
  title: string;
  doItems: string[];
  outOfScope: string[];
  proposedCriteria: string[];
}

export interface SimilarTask {
  id: number;
  title: string;
  status: string;
  score: number;
  reason: string;
}

export interface SupervisorDraft {
  purpose: string;
  background: string[];
  doItems: string[];
  outOfScope: string[];
  cautions: string[];
  /** Fixed criteria first, then the proposed ones, at most ten. / 完了条件 */
  criteria: string[];
  fixedCriteria: string[];
  similar: SimilarTask[];
  dependsOn: Array<{ id: number; title: string; reason: string }>;
  priority: { value: 'high' | 'medium' | 'low'; reason: string };
  /** The five prose sections as the task description. / 説明文 */
  description: string;
}

/**
 * The fixed criteria first, then the rest, without duplicates, at most ten.
 *
 * @param criteria - Criteria in any order / 完了条件
 * @returns The list to file / 起票する完了条件
 */
export function withFixedCriteria(criteria: readonly string[]): string[] {
  const rest = criteria
    .map((c) => c.trim())
    .filter((c) => c && !FIXED_CRITERIA.includes(c as never));
  return [...FIXED_CRITERIA, ...[...new Set(rest)]].slice(0, MAX_CRITERIA);
}

/** Priority from the request's urgency words. */
function priorityOf(text: string): SupervisorDraft['priority'] {
  const urgent = text.match(/急ぎ|至急|先に|優先して|最優先/);
  if (urgent) return { value: 'high', reason: `依頼文に「${urgent[0]}」があるため` };
  const later = text.match(/いつか|後で|あとで|余裕があれば/);
  if (later) return { value: 'low', reason: `依頼文に「${later[0]}」があるため` };
  return { value: 'medium', reason: '依頼文に緊急度を示す言葉がないため' };
}

function cautionsOf(text: string): string[] {
  const hits = PROTECTED.filter((p) => text.includes(p));
  return [
    BASE_CAUTION,
    ...hits.map((p) => `保護パス ${p} に触れる依頼です。計画に載せ、範囲外の変更はしない`),
    ...(/schema|スキーマ/i.test(text)
      ? [
          'スキーマに触れる場合は prisma/schema/ の変更として計画に明記し、生成とサーバーの再起動は人が行う',
        ]
      : []),
  ];
}

async function similarTasks(
  source: StatusSource,
  input: SupervisorDraftInput,
): Promise<SimilarTask[]> {
  const since = new Date(source.now().getTime() - SIMILAR_LOOKBACK_DAYS * DAY_MS);
  const files = [...new Set(input.text.match(FILE_RE) ?? [])];
  const candidates = (await source.listOpenTasksSince(since).catch(() => null)) ?? [];
  return candidates
    .map((c) => {
      const body = `${c.title} ${(c.description ?? '').slice(0, 300)}`;
      const score = Math.max(
        bigramSimilarity(input.title, c.title),
        bigramSimilarity(input.text, body),
      );
      const shared = files.filter((f) => (c.description ?? '').includes(f) || c.title.includes(f));
      const reason = shared.length
        ? `同じファイル ${shared.join('、')} に触れる`
        : `題名と説明が近い（類似度 ${score.toFixed(2)}）`;
      return {
        id: c.id,
        title: c.title,
        status: c.status,
        score,
        reason,
        shares: shared.length > 0,
      };
    })
    .filter((c) => c.score >= SIMILAR_MIN || c.shares)
    .sort((a, b) => b.score - a.score || a.id - b.id)
    .slice(0, MAX_SIMILAR)
    .map(({ shares: _shares, ...rest }) => rest);
}

async function factsOf(source: StatusSource, ids: number[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const tasks = (await source.getTasks(ids).catch(() => null)) ?? [];
  const now = source.now();
  const events = await source
    .readCycleEvents(new Date(now.getTime() - HOLD_LOOKBACK_MS), OVERLAP_EVENTS)
    .catch(() => null);
  const lines: string[] = [];
  for (const t of tasks) {
    const bounces = await source
      .listTransitions({
        since: new Date(now.getTime() - 7 * DAY_MS),
        taskId: t.id,
        causes: BOUNCE_NUMERATOR_CAUSES,
      })
      .catch(() => []);
    const last = bounces[bounces.length - 1];
    let lastReason = '';
    try {
      const m = JSON.parse(last?.metadata ?? '{}') as { reason?: unknown };
      lastReason = typeof m.reason === 'string' ? m.reason.slice(0, 80) : '';
    } catch {
      // A malformed row still counts; it just has no reason to quote.
    }
    const holds = (await describeHolds(source, t, events)).reasons.map(holdLine);
    lines.push(
      [
        `#${t.id} ${t.title}（状態: ${t.status} / 段階: ${t.workflowStatus ?? 'なし'}）`,
        `直近7日の差し戻し ${bounces.length}件${lastReason ? `（最後: ${lastReason}）` : ''}`,
        ...holds,
      ].join('、'),
    );
  }
  return lines;
}

/**
 * Build the supervisor-grade draft.
 *
 * @param source - Where the facts are read from / 事実の読み取り元
 * @param input - The request and what the reader understood of it / 依頼文と読み取り結果
 * @returns The six sections and the proposals / 6節と提案
 */
export async function buildSupervisorDraft(
  source: StatusSource,
  input: SupervisorDraftInput,
): Promise<SupervisorDraft> {
  const ids = [...new Set(taskIdsIn(input.text))];
  const similar = await similarTasks(source, input);
  const named = await factsOf(source, ids);
  const background =
    named.length > 0
      ? named
      : similar.length > 0
        ? await factsOf(
            source,
            similar.map((s) => s.id),
          )
        : [];

  const mentioned = (await source.getTasks(ids).catch(() => null)) ?? [];
  const dependsOn = [
    ...mentioned
      .filter((t) => !['done', 'cancelled'].includes(t.status))
      .map((t) => ({
        id: t.id,
        title: t.title,
        reason: '依頼文で番号が挙がっている未完了のタスク',
      })),
    ...similar
      .filter((s) => s.reason.startsWith('同じファイル') && !ids.includes(s.id))
      .map((s) => ({ id: s.id, title: s.title, reason: `${s.reason}ため、先に終わらせる` })),
  ];

  const purpose = `「${input.text.trim()}」`;
  const doItems = input.doItems.length > 0 ? input.doItems : [input.title];
  const outOfScope = input.outOfScope.length > 0 ? input.outOfScope : ['指定なし'];
  const cautions = cautionsOf([input.text, ...input.doItems].join('\n'));
  const bg = background.length > 0 ? background : ['DB で確認できた根拠はありません'];

  const description = [
    '## 目的',
    purpose,
    '',
    '## 背景',
    ...bg.map((l) => `- ${l}`),
    '',
    '## やること',
    ...doItems.map((l, i) => `${i + 1}. ${l}`),
    '',
    '## 範囲外',
    ...outOfScope.map((l) => `- ${l}`),
    '',
    '## 注意',
    ...cautions.map((l) => `- ${l}`),
  ].join('\n');

  return {
    purpose,
    background: bg,
    doItems,
    outOfScope,
    cautions,
    criteria: withFixedCriteria(input.proposedCriteria),
    fixedCriteria: [...FIXED_CRITERIA],
    similar,
    dependsOn,
    priority: priorityOf(input.text),
    description,
  };
}
