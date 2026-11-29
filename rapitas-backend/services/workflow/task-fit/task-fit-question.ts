/**
 * task-fit-question
 *
 * The questions and report sections shown when the task-fit judgement stops a
 * task: how to split it, and each undecided design choice. Pure text —
 * research-criteria-question.ts puts them into the one `json:options` block.
 */
import type { FitSplitPart, TaskFit, TaskFitVerdict } from './task-fit';

/** Id of the split question in the options block. */
export const SPLIT_QUESTION_ID = 'split';
/** Option keys of the split question. */
export const SPLIT_OPTION = { split: 'split', keep: 'keep' } as const;
/** Prefix of a design question's id; the decision id follows. */
export const DESIGN_QUESTION_PREFIX = 'design:';

/** What research-criteria-question.ts adds to its question.md. */
export interface TaskFitQuestions {
  sections: string[];
  questions: object[];
}

/** A part as shown in the question. */
type ShownPart = Pick<FitSplitPart, 'title' | 'scope' | 'acceptanceCriteria'>;

/**
 * How the size is shown (#1614). `ask`: the older size question. `deferred`:
 * the task is split after the answer, so only the parts are listed. `failed`:
 * an automatic split failed and the person decides whether to try again.
 */
export interface TaskFitQuestionOptions {
  mode?: 'ask' | 'deferred' | 'failed';
  /** Parts of the automatic split (deferred, failed). */
  parts?: ShownPart[];
  /** Why the automatic split failed. */
  error?: string;
}

function partLines(parts: ShownPart[]): string[] {
  return parts.flatMap((p, i) => [
    `### ${i + 1}部目: ${p.title}${i === 0 ? '（このタスクに残る）' : ''}`,
    `範囲: ${p.scope}`,
    ...p.acceptanceCriteria.map((c) => `- ${c}`),
    '',
  ]);
}

function splitQuestion(parts: ShownPart[], fileCount: number): object {
  const base = { id: SPLIT_QUESTION_ID, summary: '大きすぎるタスクをどう分けるか' };
  if (parts.length === 0) {
    return {
      ...base,
      options: [],
      freeTextRequired: true,
      freeTextReason: '調査が有効な分割案を出していないため、分け方を書いてください',
      recommended: '',
      recommendedReason: '',
    };
  }
  return {
    ...base,
    options: [
      {
        key: SPLIT_OPTION.split,
        label: `${parts.length}つに分ける`,
        consequence:
          '2部目以降を後続タスクとして起票し、このタスクの完了条件を1部目に書き換える（完了条件の書き直しを同時に選んでも1部目を優先）',
      },
      {
        key: SPLIT_OPTION.keep,
        label: '分けずに進める',
        consequence: '何も変えずに計画から進む。差し戻しが増えやすい',
      },
    ],
    freeTextRequired: false,
    freeTextReason: null,
    recommended: SPLIT_OPTION.split,
    recommendedReason: `変更予定が ${fileCount} ファイルで目安を超え、12ファイル以下に比べて差し戻しが増えた実績があるためです。`,
  };
}

/**
 * Sections and questions for a stopped task.
 *
 * @param fit - The researcher's report / 調査の申告
 * @param verdict - The judgement on it / 判定
 * @param opts - How the size is shown / 大きさの見せ方
 * @returns Markdown lines and option-block questions / 本文の行と質問
 */
export function taskFitQuestions(
  fit: TaskFit,
  verdict: TaskFitVerdict,
  opts: TaskFitQuestionOptions = {},
): TaskFitQuestions {
  const sections: string[] = [];
  const questions: object[] = [];
  const mode = opts.mode ?? 'ask';
  const parts = opts.parts ?? [];
  if (mode === 'deferred') {
    sections.push(
      '## 大きさ',
      `独立した目的が ${parts.length} つあります。回答の後に自動で分け、1部目をこのタスクに残し、残りを後続のタスクとして起票します。`,
      '',
      ...partLines(parts),
    );
  } else if (mode === 'failed') {
    sections.push(
      '## 自動の分割の失敗',
      `目的ごとに分けようとしましたが失敗しました（${opts.error ?? '理由不明'}）。「分ける」を選ぶと、起票済みの後続を再利用して続きから分けます。`,
      '',
      ...partLines(parts),
    );
    questions.push(splitQuestion(parts, fit.plannedFiles.length));
  } else if (verdict.oversized) {
    sections.push(
      '## 大きさ',
      `変更予定は ${fit.plannedFiles.length} ファイル、種類は ${fit.kinds.join('、') || '未申告'} です。1つのタスクで進めるには大きすぎます。`,
      '',
      ...partLines(fit.split),
    );
    questions.push(splitQuestion(fit.split, fit.plannedFiles.length));
  }
  if (fit.openDecisions.length > 0) {
    sections.push('## 決めていない設計', '説明に書かれていない、次の判断が残っています。', '');
    for (const d of fit.openDecisions) {
      sections.push(
        `- ${d.summary}`,
        ...d.options.map(
          (o) => `  - ${o.key}: ${o.label}${o.consequence ? `（${o.consequence}）` : ''}`,
        ),
      );
      const free = d.options.length === 0;
      questions.push({
        id: `${DESIGN_QUESTION_PREFIX}${d.id}`,
        summary: d.summary,
        options: d.options,
        freeTextRequired: free,
        freeTextReason: free ? '調査が選択肢を2つ以上示せなかった判断のため' : null,
        recommended: d.recommended,
        recommendedReason: d.recommendedReason,
      });
    }
    sections.push('');
  }
  return { sections, questions };
}
