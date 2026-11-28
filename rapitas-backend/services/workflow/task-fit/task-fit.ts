/**
 * task-fit
 *
 * Whether a task can be handed to an agent (#1573): is it too large, and does
 * it leave design decisions the description does not make. The researcher
 * reports both in a `json task-fit` block; this holds the instruction, the
 * parser and the thresholds, so the verdict is deterministic. Pure — stopping
 * the workflow and applying answers live elsewhere.
 */
import { PLAN_MAX_CHANGED_FILES } from '../plan-size-policy';

/** The fence label of the researcher's machine-readable block. */
export const TASK_FIT_BLOCK_LABEL = 'task-fit';

// NOTE: Typed as string[] on purpose — a union derived with `as const` would
// pull this into the type-guard generator.
/** Kinds of change a task can touch. */
export const TASK_FIT_KINDS: readonly string[] = [
  'api',
  'screen',
  'detection',
  'schema',
  'workflow',
  'other',
];

// NOTE: Measured 2026-11-20..28: tasks over 12 changed files bounced 3+ times
// in 42% of cases against 21% below. 13 alone would stop about 45% of tasks, so
// it only stops together with several kinds (the kind count is not measured;
// plannedFileCount and kinds are recorded to recalibrate).
/** File count that stops a task only when it also spans several kinds. */
export const TASK_FIT_MIXED_FILE_LIMIT = 13;
/** Number of kinds that counts as "several". */
export const TASK_FIT_MIXED_KINDS = 3;

const MAX_PARTS = 4;
const MAX_OPTIONS = 4;

/** One part of a proposed split. */
export interface FitSplitPart {
  title: string;
  scope: string;
  acceptanceCriteria: string[];
}

/** One choice of an undecided design question. */
export interface FitDecisionOption {
  key: string;
  label: string;
  consequence: string;
}

/** A decision the implementer would otherwise make mid-work. */
export interface FitDecision {
  id: string;
  summary: string;
  /** Empty when fewer than two choices were given: asked as free text. */
  options: FitDecisionOption[];
  /** An option key, or '' when the researcher gave no usable recommendation. */
  recommended: string;
  recommendedReason: string;
}

/** The researcher's report. */
export interface TaskFit {
  plannedFiles: string[];
  kinds: string[];
  /** Empty when no valid split was proposed. */
  split: FitSplitPart[];
  openDecisions: FitDecision[];
}

/** The verdict on a report. */
export interface TaskFitVerdict {
  oversized: boolean;
  stop: boolean;
  reasons: string[];
}

const text = (v: unknown) => (typeof v === 'string' ? v.replace(/```/g, '').trim() : '');
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const strings = (v: unknown) => [...new Set(list(v).map(text).filter(Boolean))];

/** A split needs two or more parts, each with a title, a scope and criteria. */
function parseSplit(raw: unknown): FitSplitPart[] {
  const parts = list(raw).map((p) => {
    const o = (p ?? {}) as Record<string, unknown>;
    return {
      title: text(o.title),
      scope: text(o.scope),
      acceptanceCriteria: strings(o.acceptanceCriteria),
    };
  });
  const complete = parts.every((p) => p.title && p.scope && p.acceptanceCriteria.length > 0);
  if (parts.length < 2 || !complete) return [];
  if (parts.length <= MAX_PARTS) return parts;
  // Surplus parts are folded into the last one so no requirement is dropped.
  const rest = parts.slice(MAX_PARTS - 1);
  return [
    ...parts.slice(0, MAX_PARTS - 1),
    {
      title: rest[0].title,
      scope: rest.map((p) => p.scope).join(' / '),
      acceptanceCriteria: rest.flatMap((p) => p.acceptanceCriteria),
    },
  ];
}

/**
 * NOTE: A malformed entry is kept as a free-text question, never dropped —
 * dropping it would let the gate be passed by writing the block badly.
 */
function parseDecisions(raw: unknown): FitDecision[] {
  const used = new Set<string>();
  return list(raw).flatMap((d, i): FitDecision[] => {
    const o = (typeof d === 'string' ? { summary: d } : (d ?? {})) as Record<string, unknown>;
    const summary = text(o.summary) || text(o.id);
    if (!summary) return [];
    let id = text(o.id).replace(/\s+/g, '-') || `d${i + 1}`;
    while (used.has(id)) id = `${id}-${i + 1}`;
    used.add(id);
    const keys = new Set<string>();
    let options = list(o.options)
      .flatMap((x): FitDecisionOption[] => {
        const c = (x ?? {}) as Record<string, unknown>;
        const key = text(c.key);
        const label = text(c.label);
        if (!key || !label || keys.has(key)) return [];
        keys.add(key);
        return [{ key, label, consequence: text(c.consequence) }];
      })
      .slice(0, MAX_OPTIONS);
    if (options.length < 2) options = [];
    const recommended = options.some((x) => x.key === text(o.recommended))
      ? text(o.recommended)
      : '';
    return [{ id, summary, options, recommended, recommendedReason: text(o.recommendedReason) }];
  });
}

/**
 * The researcher's report in research.md.
 *
 * @param researchMd - research.md / 調査結果
 * @returns The report, or null when there is no readable block with planned files / 読めない場合 null
 */
export function extractTaskFit(researchMd: string): TaskFit | null {
  const fence = new RegExp(
    '```json[ \\t]+' + TASK_FIT_BLOCK_LABEL + '[^\\n]*\\n([\\s\\S]*?)```',
    'gi',
  );
  // The last one: the report may quote the instruction's example earlier on.
  const body = [...researchMd.matchAll(fence)].pop()?.[1];
  if (!body) return null;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return null;
  }
  const plannedFiles = strings(raw?.plannedFiles);
  if (plannedFiles.length === 0) return null;
  return {
    plannedFiles,
    kinds: strings(raw.kinds).filter((k) => TASK_FIT_KINDS.includes(k)),
    split: parseSplit(raw.split),
    openDecisions: parseDecisions(raw.openDecisions),
  };
}

/**
 * Whether the task should be stopped before planning.
 *
 * @param fit - The researcher's report / 調査の申告
 * @returns Oversize flag, stop flag and reason codes / 超過・停止・理由コード
 */
export function judgeTaskFit(fit: TaskFit): TaskFitVerdict {
  const files = fit.plannedFiles.length;
  const reasons: string[] = [];
  if (files > PLAN_MAX_CHANGED_FILES) reasons.push('file_count');
  else if (files >= TASK_FIT_MIXED_FILE_LIMIT && fit.kinds.length >= TASK_FIT_MIXED_KINDS) {
    reasons.push('file_count_mixed_kinds');
  }
  const oversized = reasons.length > 0;
  if (fit.openDecisions.length > 0) reasons.push('open_decisions');
  return { oversized, stop: reasons.length > 0, reasons };
}

const EXAMPLE = `\`\`\`json ${TASK_FIT_BLOCK_LABEL}
{"plannedFiles":["path"],"kinds":["api"],"split":[{"title":"..","scope":"..","acceptanceCriteria":[".."]}],"openDecisions":[{"id":"d1","summary":"..","options":[{"key":"A","label":"..","consequence":".."}],"recommended":"A","recommendedReason":".."}]}
\`\`\``;

/** What the researcher is told to add to research.md. */
export const TASK_FIT_INSTRUCTION: Readonly<Record<'ja' | 'en', string>> = {
  ja: `## 大きさと決めていない設計の判定（必須）
research.md に \`## 決めていない設計\` の節を作り、実装の担当が途中で決めることになる判断を列挙してください（誰が何を書くか、書き込みの条件、順序が入れ替わったときの挙動など）。最後に次の \`json ${TASK_FIT_BLOCK_LABEL}\` ブロックを必ず付けてください。
- plannedFiles: 変更・新規作成するファイルのパス全部（テストを含む）。
- kinds: ${TASK_FIT_KINDS.join(' / ')} のうち当てはまるもの。
- split: 変更予定が ${TASK_FIT_MIXED_FILE_LIMIT} 件以上になる場合は、2〜${MAX_PARTS}部の分け方（各部に title、scope、1件以上の acceptanceCriteria。1部目がこのタスクに残る）。それ未満は空配列。
- openDecisions: 上の判断のうち、**選び方で振る舞いが変わり、かつタスクの説明に書かれていないもの**だけ。各件に2〜${MAX_OPTIONS}個の options と recommended、recommendedReason を付けます。説明に書かれている判断や実装の細部は入れません。無ければ空配列。
${EXAMPLE}`,
  en: `## Size and undecided design (required)
Add a \`## 決めていない設計\` section to research.md listing the decisions the implementer would have to make mid-work (who writes what, the condition of each write, what happens when the order changes). End with this \`json ${TASK_FIT_BLOCK_LABEL}\` block.
- plannedFiles: every path you expect to change or create, tests included.
- kinds: those that apply among ${TASK_FIT_KINDS.join(' / ')}.
- split: with ${TASK_FIT_MIXED_FILE_LIMIT} or more planned files, 2 to ${MAX_PARTS} parts (each with title, scope and at least one acceptanceCriteria; part 1 stays in this task). Otherwise an empty array.
- openDecisions: only decisions that **change behaviour and are not stated in the task description**, each with 2 to ${MAX_OPTIONS} options, recommended and recommendedReason. Leave out stated decisions and implementation details. Empty array when none.
${EXAMPLE}`,
};
