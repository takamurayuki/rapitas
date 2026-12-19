/**
 * visual-direction-generate
 *
 * Builds the input of the three directions from requirements.md, runs the model
 * and saves the round as a question (task 2061). Every failure becomes a
 * question that asks to regenerate. Not responsible for deciding when to ask.
 */
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import { writeWorkflowFile } from '../workflow-file-utils';
import { notifyIntakeQuestionPending } from '../../communication/notification-service';
import { readRequirementsFile } from '../../scheduling/requirements-document-reader';
import { sectionLines } from '../../organization/requirements-task-plan';
import { generateOne, MockTimeoutError } from '../screen-mock/screen-mock-settle';
import { MOCK_HTML_MAX_BYTES, MOCK_SUMMARY_MAX } from '../screen-mock/screen-mock-question';
import { withRoundLock } from '../screen-mock/screen-mock-store';
import {
  BUTTON_KEYS,
  COLOR_KEYS,
  VISUAL_DENSITIES,
  designSystemFor,
  type Variant,
} from './visual-direction-style';
import { readStyleFields } from './visual-direction-render';
import {
  buildVisualFailureQuestion,
  buildVisualGeneratingQuestion,
  buildVisualQuestion,
  type VisualMeta,
  type VisualMock,
} from './visual-direction-question';
import { isCurrentVisualRound, recordVisualRound } from './visual-direction-store';

const log = createLogger('visual-direction');

const SECTIONS = ['概要', 'ユーザーストーリー', '非機能要件'];
const UNCONFIRMED = '未確認(requirements.md に記載がありません)';
const VARIANTS: Variant[] = [1, 2, 3];
/** Room left for the stylesheet the system appends. */
const MODEL_HTML_MAX_BYTES = MOCK_HTML_MAX_BYTES - 4096;

/** One round to run. */
export interface AskVisualInput {
  round: number;
  /** Status the transition leaves; the task itself stays at awaiting_question. */
  fromStatus: string;
  rejections: { round: number; reason: string }[];
  previous: VisualMock[];
}

interface ProjectTask {
  id: number;
  title: string;
  dir: string;
  defaultBranch: string | null;
}

async function loadProjectTask(taskId: number): Promise<ProjectTask> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      title: true,
      workingDirectory: true,
      theme: { select: { workingDirectory: true, defaultBranch: true } },
    },
  });
  if (!task) throw new Error(`Task ${taskId} not found`);
  const dir = task.workingDirectory?.trim() || task.theme?.workingDirectory?.trim() || '';
  return {
    id: taskId,
    title: task.title,
    dir,
    defaultBranch: task.theme?.defaultBranch ?? null,
  };
}

async function requirementSections(task: ProjectTask): Promise<string> {
  const doc = (await readRequirementsFile(task.dir, task.defaultBranch)) ?? '';
  return SECTIONS.map((name) => {
    const body = sectionLines(doc, name).join('\n').trim();
    return `### ${name}\n${body || UNCONFIRMED}`;
  }).join('\n\n');
}

function buildPrompt(input: AskVisualInput, requirements: string, variant: Variant): string {
  const density = VISUAL_DENSITIES[variant];
  const previous = input.previous
    .map((m) => `- ${m.system}: ${m.summary}（主色 ${m.style.colors.primary}）`)
    .join('\n');
  const rejections = input.rejections.map((r) => `- ${r.round} 回目: ${r.reason}`).join('\n');
  return `このプロジェクトの「見た目の方向」の案を1つ作ってください。案の番号: ${variant}。
代表の画面を1つ選んで題材にし、色・文字・余白・密度が他の案と違う見た目にします。

## この案の条件
- 土台にする既存のデザインの決まり: ${designSystemFor(input.round, variant)}
- 密度: ${density.label}。本文の文字 ${density.fontSize.join('〜')}px、余白の単位 ${density.spaceUnit}px

## 要件定義書（requirements.md）
${requirements}

目的・利用者・端末・場面のうち、上の節に記載が無い項目は未確認とし、推測で補わないこと。
${previous ? `\n## 前の回の案（避けること）\n${previous}\n` : ''}${rejections ? `\n## 却下された理由（全回）\n${rejections}\n` : ''}
## HTML の条件
- 1つの HTML 文書。外部の読み込みとスクリプトは使わない。CSS は style 要素か style 属性に書き、url() と @import とバックスラッシュは使わない。
- 画面の構造だけを書く。style 要素・style 属性・hidden 属性は書かない。色・文字・余白・丸み・ボタンの位置は、下の設定値からシステムが画面へ適用する。
- 次の4つの button を必ず1つ以上含め、data-place 属性を付ける: ${BUTTON_KEYS.map((k) => `data-place="${k}"`).join('、')}。dialogConfirm と dialogCancel は、data-dialog 属性を付けた1つの div の直下に置く。
- 危険な操作の表示には data-danger 属性を付ける。
- 使える要素は div span section header footer main nav aside article h1-h6 p ul ol li button input label select option textarea table thead tbody tr th td strong em small br hr a。a に href は付けない。
- ${MODEL_HTML_MAX_BYTES} バイト以下。

## 出力（次のフェンス1つだけ）
\`\`\`json screen-mock
{"summary":"この案の特徴を1行（${MOCK_SUMMARY_MAX}字以内）","html":"<!doctype html>...",
"colors":{${COLOR_KEYS.map((k) => `"${k}":"#RRGGBB"`).join(',')}},
"fontFamily":"書体名の並び","fontSize":${density.fontSize[0]},"spaceUnit":${density.spaceUnit},"radius":4,
"buttons":{${BUTTON_KEYS.map((k) => `"${k}":"left か right"`).join(',')}},
"fitReason":"このプロジェクトに合う理由を1行（${MOCK_SUMMARY_MAX}字以内）"}
\`\`\`
buttons は、フォームの送信・ダイアログの確定・ダイアログの取り消し・画面の主な操作を左右どちらに置くか。確定と取り消しは別の側にする。radius は 0〜24。`;
}

async function generate(
  task: ProjectTask,
  input: AskVisualInput,
): Promise<{ mocks: VisualMock[] } | { failure: string }> {
  const requirements = await requirementSections(task);
  const outputs = await Promise.allSettled(
    VARIANTS.map((v) => generateOne(buildPrompt(input, requirements, v))),
  );
  const rejected = outputs.find((o) => o.status === 'rejected');
  if (rejected?.status === 'rejected') {
    log.warn({ err: rejected.reason, taskId: task.id }, '[visual-direction] generation failed');
    return {
      failure: rejected.reason instanceof MockTimeoutError ? 'timeout' : 'generation_failed',
    };
  }
  const reads = outputs.map((o, i) =>
    readStyleFields(o.status === 'fulfilled' ? (o.value ?? '') : '', VARIANTS[i]),
  );
  const mocks = reads.flatMap((r, i): VisualMock[] =>
    r.ok
      ? [
          {
            id: `mock-${i + 1}`,
            summary: r.summary,
            html: r.html,
            system: designSystemFor(input.round, VARIANTS[i]),
            style: r.style,
          },
        ]
      : [],
  );
  const primaries = new Set(mocks.map((m) => m.style.colors.primary.toLowerCase()));
  if (mocks.length !== VARIANTS.length || primaries.size !== VARIANTS.length) {
    log.warn(
      { taskId: task.id, reasons: reads.map((r) => (r.ok ? 'ok' : r.reason)) },
      '[visual-direction] generated directions refused',
    );
    return { failure: 'invalid_mock' };
  }
  return { mocks };
}

const baseOf = (input: AskVisualInput) => ({
  round: input.round,
  questionId: `screen-mock-r${input.round}`,
  rejections: input.rejections,
});

/** The row and question of a round that is still being made. */
export const generatingMeta = (input: AskVisualInput): VisualMeta => ({
  ...baseOf(input),
  state: 'generating',
  mocks: [],
});

/**
 * Make the three directions of a round whose generating row is already saved,
 * and save the result unless a newer round replaced it.
 *
 * @param taskId - Task that asks / 質問するタスク
 * @param input - Round, rejections and earlier directions / 回と前回までの情報
 */
export async function runVisualRound(taskId: number, input: AskVisualInput): Promise<void> {
  try {
    const task = await loadProjectTask(taskId);
    await withRoundLock(taskId, async () => {
      if (!(await isCurrentVisualRound(taskId, input.round))) return;
      await writeWorkflowFile(
        taskId,
        'question',
        buildVisualGeneratingQuestion(input.round, task.title),
      );
    });
    let outcome: Awaited<ReturnType<typeof generate>>;
    try {
      outcome = await generate(task, input);
    } catch (err) {
      log.error({ err, taskId }, '[visual-direction] generation crashed');
      outcome = { failure: 'generation_failed' };
    }
    const saved = await withRoundLock(taskId, async () => {
      if (!(await isCurrentVisualRound(taskId, input.round))) return false;
      const meta: VisualMeta =
        'mocks' in outcome
          ? { ...baseOf(input), state: 'ready', mocks: outcome.mocks }
          : { ...baseOf(input), state: 'failed', mocks: [], failureReason: outcome.failure };
      await recordVisualRound(taskId, 'awaiting_question', meta);
      const body =
        'mocks' in outcome
          ? buildVisualQuestion(meta, task.title)
          : buildVisualFailureQuestion(input.round, outcome.failure, task.title);
      await writeWorkflowFile(taskId, 'question', body);
      return true;
    });
    if (saved) {
      await notifyIntakeQuestionPending({ taskId, taskTitle: task.title }).catch(() => {});
    }
  } catch (err) {
    // NOTE: Not rethrown — the task is already awaiting_question, which keeps it stopped; a
    // person can regenerate from the generating question.
    log.error({ err, taskId }, '[visual-direction] could not save the question');
  }
}

/**
 * Raise a new round: record it as being made, then make it.
 *
 * @param taskId - Task that asks / 質問するタスク
 * @param input - Round, rejections and earlier directions / 回と前回までの情報
 */
export async function askVisualDirection(taskId: number, input: AskVisualInput): Promise<void> {
  await withRoundLock(taskId, () =>
    recordVisualRound(taskId, input.fromStatus, generatingMeta(input)),
  );
  await runVisualRound(taskId, input);
}
