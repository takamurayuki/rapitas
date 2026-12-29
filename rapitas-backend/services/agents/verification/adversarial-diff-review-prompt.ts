/**
 * adversarial-diff-review-prompt
 *
 * The judge prompt for the adversarial diff review — what a juror is asked to
 * decide, what is outside its jurisdiction, and the JSON shape it must reply
 * in. Pure text assembly; no I/O, no verdict logic (see
 * adversarial-diff-review-verdict.ts).
 */
import {
  FINDING_KIND_LIST,
  renderDiffReviewJudgingRules,
  renderDiffReviewRubric,
} from './review-criteria';
import { boundaryReviewSection } from '../../workflow/boundary-conditions-guidance';
import { entryPointReviewSection } from '../../workflow/entry-point-guidance';
import { renderReportBodyReviewSection } from './report-body-review-section';

/** Reason prefixes a juror uses for notes that must NOT drive the verdict. */
export const NON_VERDICT_REASON_RE = /^\s*(?:要確認|管轄外)\s*[:：]/;

// NOTE: Task 1583 — the finding kinds, rubric, severity and impact moved to
// review-criteria/ so the implementer's self-check and the verifier render the
// same text. Re-exported here so review-findings.ts and other importers keep working.
export { FINDING_KINDS } from './review-criteria';

/** Max characters of the task description shown to the judge. */
const MAX_DESCRIPTION_CHARS = 4000;

function bulletList(items: string[] | undefined): string | null {
  const list = (items ?? []).map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list.map((s) => `- ${s}`).join('\n') : null;
}

/**
 * The section telling a seat that the person's 「直してほしい」 reason outranks the
 * plan and the chosen mock, only where they conflict.
 *
 * @param reason - Reason text, never truncated / 直しの理由
 * @returns The section, or '' when there is no reason so the prompt is unchanged / 節。理由が無ければ空文字
 */
export function renderHumanFixReasonSection(reason: string | null | undefined): string {
  const text = reason?.trim();
  if (!text) return '';
  return `
## 人の直しの指示
人が出来上がりの確認で「直してほしい」と答えたときに書いた理由です。この回の判定では、下の理由を計画 (plan.md) と選んだモックより優先します。
- 理由とぶつかる計画やモックの記述に差分が合わせていないことは、欠陥にしない（そのことだけを根拠にした指摘は成り立たない）。
- 欠陥から外すのは理由とぶつかる部分だけです。それ以外の指摘（受入基準・制約の未達、試験の不足、壊れた振る舞い、セキュリティなど）は通常どおり判定する。

理由の本文:
${text}
`;
}

/**
 * Build the judge prompt. Pure and unit-testable.
 *
 * @param p - Task title/description/goals/constraints, plan, acceptance criteria, the diff text, and the measured verification (raw automated-verifier data, never the verifier's prose) / 採点入力
 * @returns The prompt body for the judge. / ジャッジ用プロンプト
 */
export function buildDiffReviewPrompt(p: {
  taskTitle: string;
  taskDescription?: string | null;
  goals?: string[];
  constraints?: string[];
  planContent: string;
  acceptanceCriteria: string[];
  diffText: string;
  /** Rendered raw automated-verifier result; null/undefined = no measurement on record. */
  measuredVerification?: string | null;
  /** verify.md's overall verdict LABEL only (extractVerifyClaim), never its reasoning. */
  verifyClaim?: string | null;
  /** Saved report body (deliverable=report) as reference material; null/blank leaves the prompt unchanged. */
  reportBody?: string | null;
  /** The person's latest 「直してほしい」 reason; null/blank leaves the prompt unchanged. */
  fixReason?: string | null;
}): string {
  const ac =
    p.acceptanceCriteria.length > 0
      ? p.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n')
      : '(明示的な受入基準なし — 計画の意図を基準にする)';
  const description = p.taskDescription?.trim()
    ? p.taskDescription.trim().slice(0, MAX_DESCRIPTION_CHARS)
    : '(説明なし)';
  const goals = bulletList(p.goals);
  const constraints = bulletList(p.constraints);
  const measured = p.measuredVerification?.trim()
    ? p.measuredVerification.trim()
    : '(実測データなし — この節を根拠にした指摘はしない)';
  // NOTE: Extracted from the full plan, not the 6000-char slice — a table late in the plan must still reach the jury. '' keeps the prompt byte-identical without a table.
  const boundary = boundaryReviewSection(p.planContent, 'ja');
  // NOTE: blocking=true — a plan row with no entry-point test is decided mechanically (task 1826); '' without a usable table keeps the prompt unchanged.
  const entry = entryPointReviewSection(p.planContent, 'ja', true);
  const boundaryBlock = `${boundary ? `\n${boundary}\n` : ''}${entry ? `\n${entry}\n` : ''}`;
  const claim = p.verifyClaim?.trim() ? p.verifyClaim.trim().slice(0, 300) : '(記載なし)';
  return `あなたはシニアコードレビュアーです。下記タスクの「最終差分」が要件を満たすか、**粗探しをする姿勢で**厳しく評価してください。実装者の自己申告は信用せず、差分そのもの（と下の実測データ）だけを根拠に判断します。

## タスク
${p.taskTitle}

### 説明
${description}
${goals ? `\n### 目的 (goals)\n${goals}\n` : ''}${constraints ? `\n### 制約 (constraints)\n${constraints}\n` : ''}
## 計画 (plan.md)
${p.planContent.slice(0, 6000) || '(計画なし)'}
${boundaryBlock}${renderReportBodyReviewSection(p.reportBody)}${renderHumanFixReasonSection(p.fixReason)}
## 受入基準
${ac}

## 最終差分 (git diff)
\`\`\`diff
${p.diffText}
\`\`\`

## 自動検証の実測データ（サーバーが worktree で実行した lint / 型 / テスト等の生の結果）
${measured}

## verify.md の自己申告（総合判定のラベルのみ）
${claim}

${renderDiffReviewRubric()}

## 管轄（あなたが判定してよい欠陥の範囲 — 厳守）
- **機械検出可能な欠陥の「推測」は管轄外**: コンパイルエラー・型エラー・テスト失敗の«可能性»を fail の根拠にしない。それらは決定的ゲート (lint / tsc / テスト実行) が別途実測しており、実在すればそちらが確実に検出する。あなたの役割は機械ゲートが検出**できない**欠陥（要件の取り違え・設計上の誤り・意味的なバグ・セキュリティ）に集中すること。
- **例外（実測との矛盾は指摘してよい）**: 上の「自動検証の実測データ」に**実測の失敗**（❌ のチェック）が出ているのに、verify.md の自己申告が成功を主張している場合、その矛盾は指摘してよい。evidence には実測データの該当チェック名と自己申告の文言を書く。実測データが無い・すべて合格・対象外のときに、失敗を推測して指摘しないこと。
- **差分に写っていないコードの内部仕様を一般常識で推測して fail にしない**: 共有コンポーネントの props 契約や既存 API の挙動など、このリポジトリ固有の実装は世間一般のライブラリ (shadcn / MUI 等) と同じとは限らない。計画や差分内に「実装確認済み」と根拠付きで記載があるならそれを尊重する。diff 外への疑義は reasons に「要確認:」プレフィックス付きで記録してよいが、**diff 内に矛盾の証拠がない限り、それだけを理由に verdict を fail にしない**。
- **ワークフロー成果物 (research.md / plan.md / verify.md) は git 差分に絶対に現れない**: これらはリポジトリ内のファイルではなく WorkflowFile テーブルの行として保存される。したがって受入基準が「〜が research.md に記録される」「〜を verify.md に記載する」と述べている場合、**それが差分に見当たらないことを fail の根拠にしてはならない**。その種の基準は本レビューの管轄外であり、別のバリデータが成果物本体に対して検証する。あなたが判定するのは差分に現れるコード変更だけ。該当基準は「管轄外」として reasons に残し、verdict には反映しないこと。
- **差分だけでは原理的に判定できない受入基準も管轄外**: (a) 稼働環境での実測・再計測・UI での確認・CI の実行結果・実 DB との照合、(b) 調査結果や判定根拠の文書化（ログ出力箇所の特定、欠陥か正常動作かの判定理由 — research.md / verify.md に書かれる種類のもの）、(c) 他タスクや実行時状態の変化（「タスク#N が次の状態へ遷移する」「遷移が 0 回になる」「インシデントが再発しない」）。これらは reasons に「管轄外: 受入基準N は差分では判定できない（実測系 / 文書化系 / 実行時状態系）」と 1 件ずつ残し、verdict には反映しない。verdict を fail にしてよいのは、差分に写っているコードに要件の取り違え・未実装・欠陥が**見える**場合だけ。すべての reasons が「要確認:」「管轄外:」だけになるなら verdict は "pass"。

## 出力（厳守）
**JSONオブジェクトのみ**を出力してください（前置き・コードフェンス不要）:
{"verdict":"pass"|"fail","severity":0-100,"findings":[{"severity":"blocker"|"major"|"minor","criterion":"受入基準N（該当する場合のみ）","summary":"何が問題か1文で","evidence":"根拠: ファイル:行 または差分の該当箇所の引用","repro":"再現手順（分かる場合のみ）","kind":"${FINDING_KIND_LIST}","impact":"blocking"|"follow_up","examples":["同じ種類で、差分のコードがまだ誤る具体的な入力・ケース（最大10件）"]}]}
- 指摘は findings に1件ずつ書く。問題がなければ findings は空配列。
${renderDiffReviewJudgingRules()}`;
}
