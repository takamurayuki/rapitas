/**
 * visual-direction-document
 *
 * Builds docs/design/visual.md and visual.css from the chosen direction and the
 * section that hands both to the implementer and verifier (task 2061). Not
 * responsible for writing files in the project — the implementer does that.
 */
import { fenced, formatCommentsForPrompt } from '../screen-mock/screen-mock-comments';
import { cssVariables } from './visual-direction-render';
import { COLOR_KEYS, type Side } from './visual-direction-style';
import { readVisualChoice, type VisualChoice } from './visual-direction-store';

const side = (s: Side) => (s === 'left' ? '左' : '右');

/**
 * The CSS variables of the chosen direction.
 *
 * @param choice - The chosen direction / 選ばれた案
 * @returns visual.css / CSS の変数
 */
export function buildVisualCss(choice: VisualChoice): string {
  const lines = cssVariables(choice.style);
  return `:root {\n${lines.map((l) => `  ${l}`).join('\n')}\n}\n`;
}

/**
 * The project's visual rules.
 *
 * @param choice - The chosen direction / 選ばれた案
 * @returns visual.md / 見た目の決まり
 */
export function buildVisualMd(choice: VisualChoice): string {
  const { colors, fontFamily, fontSize, spaceUnit, radius, buttons, fitReason } = choice.style;
  const comments = choice.comments.length
    ? `\n## 選んだときのコメント\n\n${formatCommentsForPrompt(choice.comments)}\n`
    : '';
  return `# 見た目の決まり

人が選んだ、このプロジェクトの画面の方向。画面はこの決まりに従う。CSS の変数は docs/design/visual.css にあり、アプリの全体スタイルから読み込む。

- 土台: ${choice.system}
- 特徴: ${choice.summary}
- 合う理由: ${fitReason}

## 色

| 役割 | 値 |
| --- | --- |
${COLOR_KEYS.map((k) => `| ${k} | ${colors[k]} |`).join('\n')}

## 文字・余白・角の丸み

- 書体: ${fontFamily}
- 本文の文字: ${fontSize}px
- 余白の単位: ${spaceUnit}px（余白はこの倍数にする）
- 角の丸み: ${radius}px

## ボタンの配置

- フォームの送信: ${side(buttons.formSubmit)}
- ダイアログの確定: ${side(buttons.dialogConfirm)}
- ダイアログの取り消し: ${side(buttons.dialogCancel)}
- 画面の主な操作: ${side(buttons.primaryAction)}
${comments}`;
}

/**
 * The section for a role of the task whose direction was chosen.
 *
 * @param taskId - Task / タスク
 * @param role - Which role reads it / 読む役
 * @param language - Output language / 出力言語
 * @returns The section, or '' when no direction was chosen on this task / 節。無ければ空
 * @throws {Error} A recorded choice cannot be read / 記録を読めないとき
 */
export async function buildVisualDirectionSection(
  taskId: number,
  role: 'implementer' | 'verifier',
  language: 'ja' | 'en',
): Promise<string> {
  const choice = await readVisualChoice(taskId);
  if (!choice) return '';
  const guide = {
    ja: {
      implementer:
        '次の2ファイルを、内容を1文字も変えずにこのタスクのブランチで作り、アプリの全体スタイルから docs/design/visual.css を読み込むこと。',
      verifier:
        '次の2ファイルが差分にあり、内容が下記と一致し、アプリの全体スタイルから docs/design/visual.css が読み込まれていることを照合すること。違いがあれば失敗とする。',
    },
    en: {
      implementer:
        'Create these two files on this task branch exactly as given, and load docs/design/visual.css from the app-wide stylesheet.',
      verifier:
        'Check the diff contains these two files with exactly this content and that the app-wide stylesheet loads docs/design/visual.css. Any difference is a failure.',
    },
  }[language][role];
  return `# 見た目の決まり\n\n${guide}\n\n## docs/design/visual.md\n\n${fenced(buildVisualMd(choice), 'markdown')}\n\n## docs/design/visual.css\n\n${fenced(buildVisualCss(choice), 'css')}`;
}
