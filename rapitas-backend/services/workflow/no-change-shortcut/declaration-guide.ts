/**
 * no-change-shortcut/declaration-guide
 *
 * The researcher instructions for the "no change needed" machine block (task
 * 2023), shared by both research entry points so they cannot drift apart from
 * the reader (declaration.ts).
 */
import { RESEARCH_CRITERIA_REVIEW_EN, RESEARCH_CRITERIA_REVIEW_JA } from '../criteria-review';

const BLOCK = '```json:no-change\n{"version":1,"noChange":true}\n```';

export const NO_CHANGE_DECLARATION_GUIDE_JA = `## 修正不要の欄（コード変更が一切不要な場合のみ）
コードの変更が一切不要だと確認できた場合に限り、research.md に次の欄をそのまま**1個だけ**書いてください。この欄があると計画と実装を飛ばし、独立した確認役の確認に進みます。

${BLOCK}

- 少しでも変更が必要・変更余地がある・確かめられていない場合は、この欄を書かないでください。
- 内容を変えたり、項目を足したり、引用や別のコードブロックの中に入れたりしないでください。
- \`## 結論: 修正不要\` と根拠の記載も併せて必要です（見出しだけでは省略されません）。`;

export const NO_CHANGE_DECLARATION_GUIDE_EN = `## No-change block (only when no code change at all is needed)
Only when you have confirmed that no code change is needed, put exactly **one** copy of this block in research.md. It skips planning and implementation and goes to the independent verifier.

${BLOCK}

- Do not write it if any change is needed or possible, or anything is unconfirmed.
- Do not alter it, add fields, quote it, or nest it inside another code block.
- Still write \`## 結論: 修正不要\` with your reasons; the heading alone skips nothing.`;

/** Criteria review followed by the no-change block, as the workflow researcher reads them. */
export const RESEARCH_CLOSING_JA = `${RESEARCH_CRITERIA_REVIEW_JA}\n\n${NO_CHANGE_DECLARATION_GUIDE_JA}`;
export const RESEARCH_CLOSING_EN = `${RESEARCH_CRITERIA_REVIEW_EN}\n\n${NO_CHANGE_DECLARATION_GUIDE_EN}`;
