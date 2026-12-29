/**
 * note-prompt-contract
 *
 * What the note draft's system prompt must carry, and wordings that must not
 * pass. The lines are spelled out here: comparing the prompt with the constant
 * it is built from would still pass after that constant was emptied.
 */

const FORMAT_RULES = [
  'ノートの書式（PC とスマホの両方で同じように表示される Markdown の範囲で書く）:',
  '- 見出しは ## と ### を使う（# は使わない。ノートのタイトルは別に付く）',
  '- 強調は **太字** を使う',
  '- 箇条書きは「- 」、番号付きの手順は「1. 」で書く',
  '- 表は Markdown の表で書く（1行目が見出し、2行目が | --- |）。セルの中で改行しない',
  '- コードは ``` で囲む。言語名を付けてよい（例: ```ts）',
  '- リンクは [文言](https://...) の形で、http または https の URL にする',
  '- 引用は行頭に「> 」を付ける',
  '- 生の HTML（<br>・<div>・<span> など）は使わない。改行は空行か箇条書きで表す',
  '- 特定の画面でしか効かない書き方（脚注、数式、色や文字サイズの指定、絵文字のショートコード）は使わない',
];

const SEARCH_RULE =
  'ウェブを検索できる場合は、書く前に必ず ToolSearch（query は select:WebSearch,WebFetch）で WebSearch を読み込み、WebSearch で検索して内容を確かめる。';

/**
 * The instructions a prompt lacks or waters down.
 *
 * @param prompt - The system prompt handed to the model / モデルに渡した指示
 * @returns The missing lines, empty when complete / 欠けた行（揃っていれば空）
 */
export function promptGaps(prompt: string): string[] {
  const lines = prompt.split('\n');
  const gaps = FORMAT_RULES.filter((rule) => !lines.includes(rule));
  // Exactly one line speaks of searching, so an added "do not search" fails too.
  const search = lines.filter((line) => line.includes('検索'));
  if (search.length !== 1 || search[0].replace(/^\d+\. /, '') !== SEARCH_RULE) {
    gaps.push(SEARCH_RULE);
  }
  return gaps;
}

/** Damaged prompts that must be caught, each made from the real one. */
export const PROMPT_COUNTEREXAMPLES: [string, (prompt: string) => string][] = [
  ['書式規則の展開が無い', (p) => p.slice(0, p.indexOf('ノートの書式'))],
  [
    '共通の書式規則が無い',
    (p) =>
      p
        .split('\n')
        .filter((line) => !line.startsWith('- '))
        .join('\n'),
  ],
  ['読み込むだけで検索を指示しない', (p) => p.replace('、WebSearch で検索して内容を確かめる', '')],
  [
    '検索が任意',
    (p) => p.replace('WebSearch で検索して内容を確かめる', 'WebSearch で検索してもよい'),
  ],
  ['検索しないよう指示する', (p) => `${p}\nただし検索はせずに書く。`],
];
