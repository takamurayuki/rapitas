/**
 * document-package-stage-prompts.test
 *
 * Every section heading and rule of the former single system prompt must live in
 * the stage prompt(s) that need it. The table below is that prompt's inventory;
 * one missing entry fails the test.
 */
import { describe, expect, it } from 'bun:test';
import { STAGE_PROMPTS, type StageKey } from './document-package-stage-prompts';

const ALL: StageKey[] = ['requirements', 'design', 'claude_md', 'scaffold'];

/** [item as written in the former prompt, stages that must carry it] */
const INVENTORY: [string, StageKey[]][] = [
  // Output-format instruction: every stage must still demand bare JSON.
  ['出力形式（JSONのみ・他の文字列は一切含めない）:', ALL],
  ['JSONのみ出力。', ALL],
  // Shared rules and elicited-facts handling: every stage.
  ['## 共通ルール（厳守）', ALL],
  ['技術は必ず1つに確定する。', ALL],
  ['具体的・実装可能なレベルまで落とし込む。', ALL],
  ['日本語で記述する', ALL],
  ['## ヒアリング結果の扱い（最重要）', ALL],
  ['空欄は「未確認」を意味する。', ALL],
  ['空欄の項目について数値を創作してはならない。', ALL],
  ['ヒアリング由来か仮定かが分かるように書く', ALL],
  ['`context.assets` に既存資産があるなら', ALL],
  ['`context.budget` / `context.team` が小さいなら', ALL],
  ['`context.domainRules` は機能要件・非機能要件・スコープ外のいずれかに必ず反映する。', ALL],
  ['`reviewAnswers` がある場合は', ALL],
  // requirements: 9 sections and rules.
  ['## requirements（要件定義書）に必ず含めるセクション（この順序）', ['requirements']],
  ['1. # 概要', ['requirements']],
  ['2. # ユーザーストーリー', ['requirements']],
  ['3. # 機能要件', ['requirements']],
  ['4. # 画面一覧', ['requirements']],
  ['5. # 非機能要件', ['requirements']],
  ['6. # 受け入れ基準', ['requirements']],
  ['7. # 画面導線', ['requirements']],
  ['8. # 前提と未決事項', ['requirements']],
  ['9. # スコープ外', ['requirements']],
  ['`入力` に挙げた連携先・データ源は、その機能の受け入れ基準か画面導線で', ['requirements']],
  ['**`[F-xx]` が行頭（箇条書き記号か `###` の直後）に来ること**が必須', ['requirements']],
  ['**1機能あたり最低3件**。', ['requirements']],
  ['**差分だけで判定できる**', ['requirements']],
  ['**画面(ルートか画面名)と操作(押す/選ぶ/入力する等)の両方を必ず含める**。', ['requirements']],
  ['| # | 前提/未決事項 | 現在の扱い（仮定した値） | 決める人 | 決める期限 |', ['requirements']],
  // design: 8 sections and the requirement-linking rule.
  ['## design（設計書）に必ず含めるセクション（この順序）', ['design']],
  ['1. # アーキテクチャ概要', ['design']],
  ['2. # 技術スタック', ['design']],
  ['3. # ディレクトリ構成', ['design']],
  ['4. # データモデル', ['design']],
  ['5. # API設計', ['design']],
  ['6. # 主要処理フロー', ['design']],
  ['7. # エラーハンドリング/バリデーション方針', ['design']],
  ['8. # 環境変数', ['design']],
  ['選定理由は**このアプリの要件に紐づける**。', ['design']],
  ['汎用の3点セット（フレームワーク+DB+言語）で済ませない。', ['design']],
  // ADR: summary table, 5-8 entries, seven items, exact match with the stack.
  ['## adr（技術選定記録 / Architecture Decision Records）', ['design']],
  ['`# 技術選定記録 (ADR)` と決定サマリ表', ['design']],
  ['`## ADR-0001: <決定の主題>` 形式で5〜8件', ['design']],
  ...[
    '**ステータス**',
    '**文脈**',
    '**決定**',
    '**検討した代替案**',
    '**却下理由**',
    '**トレードオフ**',
    '**撤回条件**',
  ].map((item): [string, StageKey[]] => [item, ['design']]),
  ['design.mdの技術スタック表と**完全に一致させる**。', ['design']],
  ['対象とすべき決定（該当するものを優先。', ['design']],
  // CLAUDE.md: six sections, five Claude Behavior items.
  ['## claude_md（CLAUDE.md / エージェント行動規範）に必ず含めるセクション', ['claude_md']],
  ['1. # Project Overview', ['claude_md']],
  ['2. # Development Commands', ['claude_md']],
  ['3. # Coding Rules', ['claude_md']],
  ['4. # Testing Policy', ['claude_md']],
  ['5. # Git Policy', ['claude_md']],
  ['6. # Claude Behavior', ['claude_md']],
  ['実装前に設計提案が必要なケース', ['claude_md']],
  ['**ADRに記録された技術を別の技術に置き換える実装は禁止**。', ['claude_md']],
  ['不明点は仮定で進めず必ず質問する', ['claude_md']],
  ['テスト・ドキュメントも同時に更新する', ['claude_md']],
  ['禁止行動（本番DB操作・APIキーハードコード・承認なしのスキーマ変更）', ['claude_md']],
  ['「実装前・実装中・実装後」のチェックリスト', ['claude_md']],
  // scaffold: required files, path rules, lockfile ban, 40 files / 64KB.
  ['## scaffold（プロジェクト雛形）', ['scaffold']],
  ['必ず含めるもの:', ['scaffold']],
  ['`pnpm install`（または該当のパッケージマネージャ）が', ['scaffold']],
  ['「0件でも成功する」状態', ['scaffold']],
  ['これは設計書の「ディレクトリ構成」「技術スタック」と**完全に一致**させること。', ['scaffold']],
  [
    'ルートの `package.json`（scripts に dev / lint / typecheck / test / build を定義。',
    ['scaffold'],
  ],
  ['ワークスペース定義ファイルも', ['scaffold']],
  ['TypeScript 設定（`tsconfig.json` / 必要なら `tsconfig.base.json`）', ['scaffold']],
  ['lint / format 設定、テストランナー設定', ['scaffold']],
  ['パッケージごとの `package.json` と、**各パッケージに1つだけ**エントリのスタブ', ['scaffold']],
  ['`src/index.ts` に `export {};` 程度。機能は実装しない', ['scaffold']],
  ['**通ることが自明なテスト1本**だけ置く', ['scaffold']],
  [
    '依存のバージョンは設計書の技術スタック表と一致させる。存在しないバージョンを書かない。',
    ['scaffold'],
  ],
  ['機能実装・画面実装は含めない（土台のみ）。', ['scaffold']],
  // ADR target decisions.
  ['アプリ固有の中核機能を担う技術', ['design']],
  ['データストアの選択', ['design']],
  ['認証/認可方式とテナント分離の方式', ['design']],
  ['同期処理か非同期処理か', ['design']],
  ['配信形態（Web / PWA / ネイティブ / デスクトップ）', ['design']],
  ['ホスティング・インフラ構成', ['design']],
  ['外部APIへの依存とその代替可能性', ['design']],
  ['`.gitignore`（`node_modules`、ビルド出力、`.env` を必ず含める）', ['scaffold']],
  ['`.env.example`（設計書の「環境変数」と一致させる）', ['scaffold']],
  ['パスは**プロジェクト相対のみ**。', ['scaffold']],
  ['`docs/`、`.claude/`、`.git/`、`node_modules/` 配下は出力しない', ['scaffold']],
  ['**lockfile は出力しない**', ['scaffold']],
  ['ファイル数は**40個以内**、1ファイル 64KB 以内。', ['scaffold']],
  ['`onlyBuiltDependencies`', ['scaffold']],
];

describe('stage prompts keep every section and rule of the former prompt', () => {
  it.each(INVENTORY)('%s', (item, stages) => {
    for (const stage of stages) expect(STAGE_PROMPTS[stage]).toContain(item);
  });

  it('keeps each stage-specific item out of the other stages', () => {
    for (const [item, stages] of INVENTORY) {
      if (stages.length === ALL.length) continue;
      for (const other of ALL.filter((s) => !stages.includes(s))) {
        expect(STAGE_PROMPTS[other]).not.toContain(item);
      }
    }
  });

  it('asks each stage for its own JSON keys only', () => {
    const keysOf = (s: StageKey) =>
      [...STAGE_PROMPTS[s].matchAll(/^ {2}"(\w+)":/gm)].map((m) => m[1]);
    expect(keysOf('requirements')).toEqual(['requirements']);
    expect(keysOf('design')).toEqual(['tech_rationale', 'design', 'adr']);
    expect(keysOf('claude_md')).toEqual(['claude_md']);
    expect(STAGE_PROMPTS.scaffold).toContain('"scaffold": [{ "path"');
  });
});
