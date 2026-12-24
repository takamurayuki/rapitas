/**
 * screen-mock-prompt
 *
 * The instruction that asks a model for one mock (#1913), and the limits it states.
 * Not responsible for reading the design rules or for calling the model.
 */
import type { ScreenMock } from './screen-mock-question';
import { MOCK_FIT_MAX, usageLines, type UsageContext } from './screen-mock-usage-context';

/** Largest html of one mock, in UTF-8 bytes. */
export const MOCK_HTML_MAX_BYTES = 24576;
/** Longest one-line summary of a mock, in characters. */
export const MOCK_SUMMARY_MAX = 120;

/** Inputs of {@link buildMockPrompt}. */
export interface MockPromptInput {
  title: string;
  description: string;
  criteria: string[];
  /** The task's constraints; a mock must not show a change they forbid. */
  constraints: string[];
  /** The screen as it is today, from formatCurrentScreenSection. */
  currentScreenSection: string;
  researchExcerpt: string;
  /** The design rules; null when the project has none. */
  designDoc: string | null;
  /** The shared UX checklist (#2284); omitted or null leaves the prompt without it. */
  uxChecklist?: string | null;
  /** What the mock must serve (#2285); omitted or null leaves the prompt without it. */
  usageContext?: UsageContext | null;
  variant: 1 | 2 | 3;
  previous: ScreenMock[];
  rejections: { round: number; reason: string }[];
}

const AIMS: Record<1 | 2 | 3, string> = {
  1: '今の配置を最小限に変える案',
  2: '情報の並べ方を変える案',
  3: '操作の流れを変える案',
};

/**
 * The instruction that asks for one mock.
 *
 * @param input - Task, research, design rules and earlier rounds / 入力
 * @returns The user message / モデルへの指示
 */
export function buildMockPrompt(input: MockPromptInput): string {
  const prev = input.previous.length
    ? `\n## 前の回の案（全部、作り直しで避けること）\n${input.previous
        .map((m) => `### ${m.id}: ${m.summary}\n${m.html}`)
        .join('\n\n')}`
    : '';
  const rej = input.rejections.length
    ? `\n## 却下された理由（全回）\n${input.rejections.map((r) => `- ${r.round} 回目: ${r.reason}`).join('\n')}`
    : '';
  const [ruleLine, ruleSection] =
    input.designDoc === null
      ? [
          '末尾の『見た目の合わせ方』に従う',
          '## 見た目の合わせ方\nこのプロジェクトの既存の画面のスタイル（CSS）に合わせる。渡された情報から読み取れないときは、独自の配色や装飾を作り込まず控えめにする。',
        ]
      : ['次のデザインの決まりに従う', `## デザインの決まり\n${input.designDoc}`];
  // NOTE: The mock must keep the task, the HTML limits and the repository's document above these.
  const checklist = input.uxChecklist
    ? `\n\n## 共通の点検項目\nタスクの制約、上の「守ること」、このリポジトリのデザインの文書（無ければ既存の画面のスタイル）を優先する。食い違う項目は適用しない。\n${input.uxChecklist}`
    : '';
  const [fitField, usageSection] = input.usageContext
    ? [
        `,"fit":"この案が下の利用状況にどう合うかを1文（${MOCK_FIT_MAX}字以内）"`,
        `\n\n## 利用状況（この人がこの場面で目的を果たせる案にする）\n${usageLines(input.usageContext)}`,
      ]
    : ['', ''];
  return `画面の変更の「モック」を1つ作ってください。この案の狙い: ${AIMS[input.variant]}。

## 守ること
- タスクの制約が禁じている変更（配置・色・部品の追加など）は、どの案にも入れない。案の狙いと制約がぶつかるときは制約を優先し、制約の範囲でできる違いだけを示す。
- 1つの HTML 文書にする。外部の読み込み（link・script・画像の URL・フォント）は使わない。スクリプトは書かない。
- 使える要素は div span section header footer main nav aside article h1-h6 p ul ol li button input label select option textarea table thead tbody tfoot tr th td img strong em small br hr a style と、kbd code pre b i u s mark sub sup abbr time blockquote figure figcaption dl dt dd details summary fieldset legend caption progress だけ。a に href は付けない。
- 上に無い要素は使えない（iframe・svg・form・dialog・video・canvas など）。図やアイコンは文字か CSS の図形で表す。
- 使える属性は class id style title alt type placeholder value disabled checked selected colspan rowspan role lang dir for name tabindex hidden readonly required multiple rows cols min max step maxlength width height scope open と、aria- と data- で始まるものだけ。href と on で始まる属性（onclick など）は使えない。
- meta は charset と viewport だけ。img の src は data:image/png などの base64 だけ。
- 文字参照は &amp; &lt; &gt; &quot; &apos; &nbsp; &times; &copy; &hellip; &middot; &bull; &mdash; &ndash; &larr; &rarr; &uarr; &darr; &check; だけ。数値の文字参照（&#…）は使えない。ほかの記号は文字そのものを書く。
- コメントは <!-- と --> で囲み、中に < > と -- を書かない。
- CSS は style 要素か style 属性に書く。url() と @import、バックスラッシュ（content の \\2715 など）は使わない。
- ${MOCK_HTML_MAX_BYTES} バイト以下。${ruleLine}。
- 出力は、次の形のフェンス1つだけ（JSON は1つ、html は文字列として書く）:
\`\`\`json screen-mock
{"summary":"案の狙いを1行（${MOCK_SUMMARY_MAX}字以内）"${fitField},"html":"<!doctype html>..."}
\`\`\`

## タスク
題名: ${input.title}
説明: ${input.description}
完了条件:
${input.criteria.map((c) => `- ${c}`).join('\n')}
制約:
${input.constraints.map((c) => `- ${c}`).join('\n') || '- （なし）'}${usageSection}

${input.currentScreenSection}

## 調査の抜粋
${input.researchExcerpt}

${ruleSection}${checklist}
${prev}${rej}`;
}
