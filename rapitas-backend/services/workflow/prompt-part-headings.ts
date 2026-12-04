/**
 * Prompt Part Headings
 *
 * The table of start headings that splits an assembled workflow prompt into
 * named parts, copied from the prompt builders (ja and en). Read-only data for
 * prompt-part-metrics.ts; it does not build or change any prompt.
 *
 * NOTE: When a builder renames one of these headings, update this table too.
 * prompt-part-metrics.test.ts runs the real builders and fails when a fixed
 * part stops being recognized.
 */

/** Names of the parts an assembled prompt is split into. */
export type PromptPartKey =
  | 'system'
  | 'outputLanguage'
  | 'existingFeatureGate'
  | 'taskDescription'
  | 'reviewFeedback'
  | 'memoryKnowledge'
  | 'priorArtifacts'
  | 'roleInstruction'
  | 'testProcedure'
  | 'fileSizeNotice'
  | 'environment'
  | 'agentsMd'
  | 'phaseRules'
  | 'filingGuide'
  | 'appendedKnowledgeBase'
  | 'cliTools'
  | 'wrapper'
  | 'coldStart'
  | 'unclassified';

/** Every part key in the order used for reporting. */
export const PROMPT_PART_KEYS: readonly PromptPartKey[] = [
  'system',
  'outputLanguage',
  'existingFeatureGate',
  'taskDescription',
  'reviewFeedback',
  'memoryKnowledge',
  'priorArtifacts',
  'roleInstruction',
  'testProcedure',
  'fileSizeNotice',
  'environment',
  'agentsMd',
  'phaseRules',
  'filingGuide',
  'appendedKnowledgeBase',
  'cliTools',
  'wrapper',
  'coldStart',
  'unclassified',
];

/** Headings that open the role's system prompt (`## システム指示`). */
export const SYSTEM_HEADINGS: readonly string[] = ['## システム指示', '## System Instructions'];

/** Headings that open the cold-start handoff (workflow-cli-executor-coldstart-prompt.ts). */
export const COLD_START_HEADINGS: readonly string[] = [
  '# 短い引継ぎ（入力長超過からの復旧）',
  '# Short Handoff (recovering from a prompt-too-long failure)',
];

/** Headings of the output-language part (workflow-cli-executor-prompt.ts). */
export const OUTPUT_LANGUAGE_HEADINGS: readonly string[] = ['## 出力言語', '## Output Language'];

/** Headings that open the task description in every role context. */
export const TASK_INFO_HEADINGS: readonly string[] = ['# タスク情報', '# Task Information'];

/**
 * Line prefixes that end the system part. The system prompt contains arbitrary
 * `## ` headings, so only these may close it.
 */
export const SYSTEM_END_MARKERS: readonly string[] = [
  ...OUTPUT_LANGUAGE_HEADINGS,
  ...COLD_START_HEADINGS,
  ...TASK_INFO_HEADINGS,
];

/** Registered start headings (line prefixes) for each part. */
export const PART_HEADINGS: Readonly<Record<PromptPartKey, readonly string[]>> = {
  system: SYSTEM_HEADINGS,
  outputLanguage: OUTPUT_LANGUAGE_HEADINGS,
  existingFeatureGate: [
    '## 重要: 既存機能チェック（最優先）',
    '## CRITICAL: Existing-feature check (do this FIRST)',
  ],
  taskDescription: [
    ...TASK_INFO_HEADINGS,
    '## 明示された受入条件',
    '## Explicit acceptance criteria',
    '## ゴールアンカー',
    '## Goal anchor',
  ],
  reviewFeedback: [
    '# 検証 / CI からの差し戻し',
    '# Verification / CI feedback',
    '# 検証フェーズからの差し戻し',
    '# 批評ゲートの指摘',
    '# Critic feedback to address',
    '# 差分レビューで判明した要件・計画の不備',
    '# Requirement / plan defects found by the diff review',
    '# 計画の修正指示',
    '# Plan revision request',
    '# 要件の証拠に基づく自動再計画',
    '# Automatic replan grounded in requirements',
    '# 過去に却下された計画',
    '# Previously Rejected Plans',
    '# このテーマでの過去のゲート紛糾',
    '# Past Gate Disputes In This Theme',
    '## 大きさと設計の判定への回答',
    '## Answers to the size and design questions',
  ],
  memoryKnowledge: [
    '# 過去の知見',
    '# Prior Knowledge',
    '## 最近の失敗エピソード',
    '## Recent failure episodes',
    '## ⚠️ この種のタスクの既知の失敗パターン',
    '## ⚠️ Known pitfalls for this kind of task',
    '## 過去タスクで',
    '## Recurring misses from past tasks',
    '## Recurring verify.md rejections from past tasks',
    '## Recurring implementation rejections from past tasks',
    '# 仮説台帳',
    '# Hypothesis Ledger',
    '# 参考事例（CBR',
    '# Reference case (CBR',
    '# プレイブック',
    '# Playbook (',
  ],
  priorArtifacts: [
    '# 調査結果 (research.md)',
    '# リサーチャーの調査結果 (research.md)',
    '# Research Results (research.md)',
    '# 承認済み実装計画 (plan.md)',
    '# Approved Implementation Plan (plan.md)',
    '# レビュー指摘事項 (question.md)',
    '# Review Feedback (question.md)',
    '# 実装計画 (plan.md)',
    '# Implementation Plan (plan.md)',
    '# 変更差分 (git diff)',
    '# Changes (git diff)',
    '## 前回の検証結果（引き継ぎ）',
  ],
  roleInstruction: [
    // NOTE: An h3, because the verifier's instruction follows the diff with no `## ` heading.
    '### 検証結果の取り違え防止',
    '### Verification evidence identity',
    '## 実行モード',
    '## Execution mode',
    '## 差し戻し高リスク判定',
    '## High repair-risk run',
    '## 仮説思考の指示',
    '## Hypothesis-thinking instructions',
    '## 実装者の責務',
    '## Implementer Constraints',
    '## question.md 保存時の推奨フォーマット',
    '## Recommended format when saving question.md',
    '## 文体ルール',
    '## Style rules',
    '## 新規依存が必要になった場合',
    '## When a new dependency is needed',
    '## prisma 操作が拒否された場合',
    '## When a prisma operation is rejected',
    '## 起動の確認',
    '## 前提監査（必須',
    '## Premise audit (REQUIRED',
    '## 質問発火基準',
    '## Question-firing criteria',
    '## プレモーテム（必須）',
    '## Premortem (REQUIRED)',
    '## 自己完結ルール',
    '## Self-containment rule',
    '## 検証フェーズの厳守事項',
    '## Verification phase strict rules',
    '## Verification and publication evidence',
    '## 大きさと決めていない設計の判定（必須）',
    '## Size and undecided design (required)',
    '## アイコン作業の注意',
    '## Icon work notice',
  ],
  testProcedure: [
    '## TDDの必須手順',
    '## TDD protocol',
    '## バグ修正の必須手順',
    '## Bug-fix protocol',
    '## RED の示し方',
  ],
  fileSizeNotice: [
    '## ⚠️ 変更対象ファイルの行数状況',
    '## ⚠️ Line counts of the files this plan touches',
  ],
  environment: [
    '## 実行環境',
    '## Runtime environment',
    '## 承認済みの改善ガイダンス',
    '## 実験中の改善ガイダンス',
  ],
  // NOTE: The AGENTS.md block opens with a plain line, not a markdown heading
  // (workflow-agents-md-context.ts TEXTS.header / readErrorPrefix).
  agentsMd: [
    '対象リポジトリ自身のAGENTS.md',
    "The target repository's own AGENTS.md",
    '⚠️ AGENTS.md読込失敗',
    '⚠️ Failed to read AGENTS.md',
  ],
  phaseRules: [
    '## 厳守事項 (',
    '## STRICT RULES (Investigation-only mode)',
    '## 実装フェーズ（厳守）',
    '## Implementation phase (strict)',
    '## 重要: 結果ファイルの保存',
    '## Important: Saving Result Files',
  ],
  filingGuide: ['## 起票の振り分け'],
  appendedKnowledgeBase: ['## 関連する知識ベース'],
  cliTools: ['## 利用可能な CLI ツール'],
  wrapper: ['## Working Directory', '## Workflow Steps', '## Question Format (MANDATORY)'],
  coldStart: COLD_START_HEADINGS,
  unclassified: [],
};

/**
 * Markers that identify the role of a stored CLI prompt, checked in this order
 * against the phaseRules segments only (prior artifacts may quote them).
 */
export const ROLE_MARKERS: ReadonlyArray<{
  role: 'planner' | 'researcher' | 'implementer' | 'verifier';
  pattern: RegExp;
}> = [
  { role: 'planner', pattern: /^## 厳守事項 \(計画専用モード\)|save it as plan\.md/m },
  { role: 'researcher', pattern: /^## 厳守事項 \(調査専用モード\)|save it as research\.md/m },
  { role: 'implementer', pattern: /^## 実装フェーズ（厳守）|^## Implementation phase \(strict\)/m },
  { role: 'verifier', pattern: /\/workflow\/tasks\/\d+\/files\/verify\b/ },
];
