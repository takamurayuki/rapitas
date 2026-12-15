/**
 * model-tier-table/tier-table-data-openai
 *
 * The OpenAI rows of the model tier table, under the same rules as
 * tier-table-data.ts. Data only; read the table through tier-table.ts.
 */
import { ALL_ROLES, CHECKED_AT, ECONOMY_ROLES, NO_REVIEW_ROLES } from './tier-table-row-presets';
import type { ModelTierEntry } from './tier-table-types';

const openAiSources = (modelId: string): readonly string[] => [
  'https://platform.openai.com/docs/models',
  `https://developers.openai.com/api/docs/models/${modelId}`,
  'https://developers.openai.com/api/docs/pricing',
  'https://developers.openai.com/codex/models',
];

/** Registered OpenAI models, in table order. */
export const OPENAI_TIER_ROWS: readonly ModelTierEntry[] = [
  {
    modelId: 'gpt-6-astra',
    aliases: [],
    cliAlias: null,
    codexCliModel: 'gpt-6-astra',
    displayName: 'GPT-6 Astra',
    vendor: 'openai',
    tier: 'premium',
    price: { input: 10, output: 50 },
    contextTokens: 1_050_000,
    speed: 'Fast',
    roles: ALL_ROLES,
    notes:
      'OpenAI の旗艦（「Our most capable model for the most demanding work」）。Codex では `codex -m gpt-6-astra`。',
    status: 'current',
    checkedAt: CHECKED_AT,
    sources: openAiSources('gpt-6-astra'),
    unverified: [],
  },
  {
    modelId: 'gpt-6.1-sol',
    aliases: [],
    cliAlias: null,
    codexCliModel: 'gpt-6.1-sol',
    displayName: 'GPT-6.1 Sol',
    vendor: 'openai',
    tier: 'standard',
    price: { input: 2, output: 10 },
    contextTokens: 1_050_000,
    speed: 'Fast',
    roles: ALL_ROLES,
    notes:
      '「Near-Astra performance for complex work at a lower cost」。Codex の推奨既定（config.toml の例）で、Codex の既定コンテキストは 500,000。',
    status: 'current',
    checkedAt: CHECKED_AT,
    sources: openAiSources('gpt-6.1-sol'),
    unverified: [],
  },
  {
    modelId: 'gpt-6.2-sol',
    aliases: [],
    cliAlias: null,
    codexCliModel: 'gpt-6.2-sol',
    displayName: 'GPT-6.2 Sol',
    vendor: 'openai',
    tier: 'standard',
    price: { input: 2, output: 10, note: 'Standard・短いコンテキストの単価。キャッシュ入力 $0.10' },
    contextTokens: 1_050_000,
    speed: '未確認',
    roles: NO_REVIEW_ROLES,
    notes:
      '公式の位置づけ「Our go-to model for everyday work」（主力なので standard）。' +
      'レビューに置かないのはオペレーターの決定（#1773）で、検証役・陪審の変更は測定してから決める。',
    status: 'current',
    checkedAt: '2026-12-04',
    sources: [
      'https://developers.openai.com/api/docs/models/gpt-6.2-sol',
      'https://developers.openai.com/api/docs/pricing.md',
      'https://developers.openai.com/codex/pricing.md',
    ],
    unverified: ['速度', 'レビュー能力（未測定）'],
  },
  {
    modelId: 'gpt-6.1-terra',
    aliases: [],
    cliAlias: null,
    codexCliModel: 'gpt-6.1-terra',
    displayName: 'GPT-6.1 Terra',
    vendor: 'openai',
    tier: 'economy',
    price: { input: 1, output: 5 },
    contextTokens: 1_050_000,
    speed: 'Fast',
    roles: ECONOMY_ROLES,
    notes:
      '「A fast, efficient model for visual reasoning, precise computer use, and clear, natural writing」。コーディング向けとは案内されていない。Codex CLI 0.159.0 以降。',
    status: 'current',
    checkedAt: CHECKED_AT,
    sources: openAiSources('gpt-6.1-terra'),
    unverified: [],
  },
  {
    modelId: 'gpt-6-luna',
    aliases: [],
    cliAlias: null,
    codexCliModel: 'gpt-6-luna',
    displayName: 'GPT-6 Luna',
    vendor: 'openai',
    tier: 'economy',
    price: { input: 0.1, output: 0.5 },
    contextTokens: 1_050_000,
    speed: 'Fast',
    roles: ECONOMY_ROLES,
    notes: '「Our most efficient model for focused, high-volume tasks」。',
    status: 'current',
    checkedAt: CHECKED_AT,
    sources: openAiSources('gpt-6-luna'),
    unverified: [],
  },
  {
    modelId: 'gpt-5.3-codex',
    aliases: [],
    cliAlias: null,
    codexCliModel: null,
    displayName: 'GPT-5.3-Codex',
    vendor: 'openai',
    tier: 'standard',
    price: { input: 1.75, output: 14 },
    contextTokens: 400_000,
    speed: 'Medium',
    roles: { execute: true, review: false, orchestrate: false, research: false },
    notes:
      '公式で Deprecated（ChatGPT サインインの Codex では非推奨、API キー経由は利用可）。分類用に残し、席には置かない。',
    status: 'deprecated',
    checkedAt: CHECKED_AT,
    sources: openAiSources('gpt-5.3-codex'),
    unverified: [],
  },
];
