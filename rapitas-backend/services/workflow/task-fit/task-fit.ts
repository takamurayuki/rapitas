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
import { parsePurposes, type FitPurpose } from './auto-split/task-fit-measure';
import { RECOMMENDATION_RULES } from './open-decision-recommendation-rules';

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

// NOTE: Raised from 4 for #1614 — task 1575 had five independent purposes and
// the fifth was folded into the fourth.
/** Most parts a split files; surplus parts are folded into the last. */
export const TASK_FIT_MAX_PARTS = 5;
const MAX_PARTS = TASK_FIT_MAX_PARTS;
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
  /** Ids of the purposes it concerns (#1661); a split gives it only to their parts. */
  purposeIds?: string[];
}

/** The researcher's report. */
export interface TaskFit {
  plannedFiles: string[];
  kinds: string[];
  /** Empty when no valid split was proposed. */
  split: FitSplitPart[];
  openDecisions: FitDecision[];
  /** Independent purposes (#1614); empty in an older report. */
  purposes: FitPurpose[];
  /** Why splitting would leave a part that cannot work alone; '' when none. */
  indivisibleReason: string;
  /** Set when one kind of mechanical change is applied to many files. */
  mechanicalChange: { reason: string } | null;
  /** True when the task changes what a screen shows or how it is operated (#1913). */
  changesScreen?: boolean;
  /** Screen files are touched but nothing a person sees or does changes (#2056). */
  screenInternalFix?: { declared: true; reason: string };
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
    // NOTE: Whitespace becomes '-' as in parsePurposes, so the ids still match.
    const purposeIds = strings(o.purposeIds).map((p) => p.replace(/\s+/g, '-'));
    return [
      {
        id,
        summary,
        options,
        recommended,
        recommendedReason: text(o.recommendedReason),
        ...(purposeIds.length > 0 ? { purposeIds } : {}),
      },
    ];
  });
}

function parseMechanical(raw: unknown): { reason: string } | null {
  const reason = typeof raw === 'string' ? text(raw) : text((raw as { reason?: unknown })?.reason);
  return reason ? { reason } : null;
}

/** Only the boolean true with a non-empty reason is a declaration. */
function parseInternalFix(raw: unknown): TaskFit['screenInternalFix'] {
  const o = (raw ?? {}) as { declared?: unknown; reason?: unknown };
  const reason = text(o.reason);
  return o.declared === true && reason ? { declared: true, reason } : undefined;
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
  const screenInternalFix = parseInternalFix(raw.screenInternalFix);
  return {
    plannedFiles,
    kinds: strings(raw.kinds).filter((k) => TASK_FIT_KINDS.includes(k)),
    split: parseSplit(raw.split),
    openDecisions: parseDecisions(raw.openDecisions),
    purposes: parsePurposes(raw.purposes),
    indivisibleReason: text(raw.indivisibleReason),
    mechanicalChange: parseMechanical(raw.mechanicalChange),
    // NOTE: Only the boolean true counts — a string "true" or a missing key means no screen change.
    ...(raw.changesScreen === true ? { changesScreen: true } : {}),
    ...(screenInternalFix ? { screenInternalFix } : {}),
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
{"plannedFiles":["path"],"kinds":["api"],"purposes":[{"id":"p1","title":"..","scope":"..","files":["path"],"acceptanceCriteria":["完了条件の一字一句の写し"],"dependsOn":[]}],"indivisibleReason":"","mechanicalChange":null,"changesScreen":false,"screenInternalFix":{"declared":false,"reason":""},"split":[],"openDecisions":[{"id":"d1","summary":"..","purposeIds":["p1"],"options":[{"key":"A","label":"..","consequence":".."}],"recommended":"A","recommendedReason":".."}]}
\`\`\``;

/** What the researcher is told to add to research.md. */
export const TASK_FIT_INSTRUCTION: Readonly<Record<'ja' | 'en', string>> = {
  ja: `## 大きさと決めていない設計の判定（必須）
research.md に \`## 決めていない設計\` の節を作り、実装の担当が途中で決めることになる判断を列挙してください（誰が何を書くか、書き込みの条件、順序が入れ替わったときの挙動など）。最後に次の \`json ${TASK_FIT_BLOCK_LABEL}\` ブロックを必ず付けてください。
- plannedFiles: 変更・新規作成するファイルのパス全部（テストを含む）。
- kinds: ${TASK_FIT_KINDS.join(' / ')} のうち当てはまるもの。
- purposes: 完了条件の独立した目的ごとに1件。id、title、scope、files（その目的で触るファイル。テストを含む）、acceptanceCriteria（担当する元の完了条件を**一字一句そのまま**写す。完了条件の点検で proposed を出すときは proposed の文言で写す）、dependsOn（先に終わる必要がある目的の id）、boundaryRows（説明に \`## 境界の表\` があるときだけ。この目的の完了に当たる行の番号を、ヘッダを除く1始まりの整数の配列で。無ければ省く）。依存される側を先に並べ、1件目がこのタスクに残ります。触る製品コードのファイルが重ならない目的が2つ以上あると、質問せずに目的ごとのタスクに分けます。
- indivisibleReason: 分けると片方が単独で動かないときだけ、その理由。それ以外は空文字。ファイルが25件を超えると、この理由があっても分けます。
- mechanicalChange: 目的が1つで、同じ種類の機械的な変更を多くのファイルに当てるときだけ {"reason": ".."}。それ以外は null。
- changesScreen: 対象プロジェクトの画面のファイル（.tsx / .jsx / .vue / .svelte / .css / .scss / .sass / .less / .html。テストは除く）の新規または変更で、画面の見た目か操作が変わるときは true（真偽値）。\`rapitas-frontend/src\` に限らず、生成したプロジェクトの \`src/\` など、どのプロジェクトの画面も同じ。型の変更や、文言を伴わない内部の直しは false。
- screenInternalFix: 画面のファイルを変えるが、見た目も操作も文言も変えないときだけ {"declared": true, "reason": ".."}。理由は必須。それ以外は省くか {"declared": false, "reason": ""}。
- split: 古い形式です。purposes を書いたときは空配列。
- openDecisions: 上の判断のうち、**選び方で振る舞いが変わり、かつタスクの説明に書かれていないもの**だけ。各件に2〜${MAX_OPTIONS}個の options と recommended、recommendedReason を付けます。説明に書かれている判断や実装の細部は入れません。無ければ空配列。関係する目的の id を purposeIds に書きます（複数可）。書かない判断は、分割したどの部にも引き継がれません。
${RECOMMENDATION_RULES.ja}
${EXAMPLE}`,
  en: `## Size and undecided design (required)
Add a \`## 決めていない設計\` section to research.md listing the decisions the implementer would have to make mid-work (who writes what, the condition of each write, what happens when the order changes). End with this \`json ${TASK_FIT_BLOCK_LABEL}\` block.
- plannedFiles: every path you expect to change or create, tests included.
- kinds: those that apply among ${TASK_FIT_KINDS.join(' / ')}.
- purposes: one entry per independent purpose of the completion criteria: id, title, scope, files (the files that purpose touches, tests included), acceptanceCriteria (the task's criteria it covers, **copied word for word**; when the criteria review proposes a rewrite, copy the proposed wording), dependsOn (ids of purposes that must finish first) and boundaryRows (only when the description has a \`## 境界の表\` table: the 1-based data-row numbers, header excluded, that this purpose covers; omit otherwise). List depended-on purposes first; the first stays in this task. Two or more purposes whose product files do not overlap are split into separate tasks without a question.
- indivisibleReason: only when a part could not work alone after splitting, the reason; otherwise ''. Over 25 files the task is split anyway.
- mechanicalChange: only for one purpose applying one kind of mechanical change to many files, {"reason": ".."}; otherwise null.
- changesScreen: boolean; true when a new or changed screen file of the target project (.tsx / .jsx / .vue / .svelte / .css / .scss / .sass / .less / .html; tests excluded) changes what a screen shows or how it is operated. This is not only \`rapitas-frontend/src\`: the \`src/\` of a generated project counts the same. Type-only changes and internal fixes with no wording change are false.
- screenInternalFix: {"declared": true, "reason": ".."} only when screen files are changed but nothing shown, operated or worded changes; the reason is required. Otherwise omit it or write {"declared": false, "reason": ""}.
- split: the older form; an empty array when purposes are given.
- openDecisions: only decisions that **change behaviour and are not stated in the task description**, each with 2 to ${MAX_OPTIONS} options, recommended and recommendedReason. Leave out stated decisions and implementation details. Empty array when none. Put the ids of the purposes a decision concerns in purposeIds (several are allowed); a decision without them is carried into no part of a split.
${RECOMMENDATION_RULES.en}
${EXAMPLE}`,
};
