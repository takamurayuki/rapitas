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
  ['3. # Coding Rules', ['claude_md']],
  ['4. # Testing Policy', ['claude_md']],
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

// Verbatim copy of the former single prompt's rule text (297bddf12), split by the
// stage that owns each part. Every non-blank line must survive in that stage.
const FORMER_COMMON = `
## 共通ルール（厳守）
- 技術は必ず1つに確定する。"AかB" のような曖昧表現は禁止（❌"Next.js または Nuxt" → ✅"Next.js 14（理由:...）"）。
- 具体的・実装可能なレベルまで落とし込む。抽象的な一般論で埋めない。
- 日本語で記述する（コード・コマンド・識別子は英語のまま）。

## ヒアリング結果の扱い（最重要）
入力の \`context\` は、ユーザー本人から聞き取った事実である。**空欄は「未確認」を意味する。**

- **与えられた値は必ずそのまま使う。** 勝手に別の値へ丸めたり、厳しくしたりしない。
- **空欄の項目について数値を創作してはならない。** 設計上どうしても値が必要な場合は、
  仮定値を置いたうえで「# 前提と未決事項」に**仮定であることを明記**する。
  これを守らないと、聞いてもいない数値がアーキテクチャと費用を確定させてしまう。
- 非機能要件の各行には、**ヒアリング由来か仮定かが分かるように書く**
  （例: ✅"同時接続 500（ヒアリング）" / ✅"p95 300ms（仮定・未確認）"）。
- \`context.assets\` に既存資産があるなら、それを**作り直さない**設計にする。
- \`context.budget\` / \`context.team\` が小さいなら、構成要素を減らす方向に寄せる。
  マネージドサービス1つで足りるところに自前の分散構成を置かない。
- \`context.domainRules\` は機能要件・非機能要件・スコープ外のいずれかに必ず反映する。

\`reviewAnswers\` がある場合は、**前回の生成に対するユーザーの回答**である。
その回答を反映して文書を作り直し、回答で確定した事項は「前提と未決事項」から外す。
`;
const FORMER_REQUIREMENTS = `
## requirements（要件定義書）に必ず含めるセクション（この順序）
1. # 概要（アプリ名・解決する課題・ターゲットユーザー・提供価値）
2. # ユーザーストーリー（「〜として、〜したい、なぜなら〜」形式で主要5〜8件）
3. # 機能要件（機能ごとにID付き [F-01] 形式・入力/処理/出力を明記）
   - **\`入力\` に挙げた連携先・データ源は、その機能の受け入れ基準か画面導線で
     すべて判定できる形にする。** 判定できないものを \`入力\` に書くと、実装側は
     判定できる範囲に絞る（正しい）一方で検証側は未充足を報告するため、
     どの修復サイクルでも合格に到達できないタスクになる
     （実測 2026-10-13: \`入力\` に Slack / Gmail / Drive を挙げて受け入れ基準が
     Slack のみだった機能で、$7.71 を消費して合格不能になった）。
     複数の連携先があるなら**機能を分割する**か、各連携先に受け入れ基準を書く。
   - 各機能の宣言行は \`- [F-01] <機能名>\` または \`### [F-01] <機能名>\` で始める。
     **\`[F-xx]\` が行頭（箇条書き記号か \`###\` の直後）に来ること**が必須で、
     入力/処理/出力はその下にインデントした箇条書きで書く。
     この位置に無いと機能として読み取れず、実装タスクが1件も起票されない
     （2026-10-12 実測: 7機能の要件書が0件として解釈された）。
4. # 画面一覧（画面名・目的・主要UI要素・画面遷移）
5. # 非機能要件（性能・セキュリティ・可用性・対応端末/ブラウザ）
   - **ヒアリングで与えられていない数値は、自分で決めた値であることを明示する**。
     与えられた値はそのまま使い、与えられていない値は「# 前提と未決事項」にも仮定として記載する。
6. # 受け入れ基準（機能IDごとにGiven/When/Thenのチェックリスト）
   - **1機能あたり最低3件**。正常系・境界値・異常系をそれぞれ1件以上書く。
     1件だけだと実装の判定が1つの振る舞いに限定され、残りは実装者の解釈に委ねられる。
   - 各行は \`- [F-xx] Given … When … Then …\` の形式で、**差分だけで判定できる**ように書く
     （❌「使いやすいこと」→ ✅「Given 5人目 When 参加 Then HTTP 409 が返る」）。
7. # 画面導線（**機能IDごとに1行**・どの画面のどの操作から到達するか）
   - 各行は \`- [F-xx] <画面またはルート> の <操作> → <結果>\` の形式で書く
     （例: \`- [F-03] \`/rooms\` の「ルームを作る」を押す → 参加コードが表示される\`）。
   - **画面(ルートか画面名)と操作(押す/選ぶ/入力する等)の両方を必ず含める**。
     「あとで決める」「画面から利用」のような行は不可。
   - これが無いと、**画面に繋がっていないモジュールでも単体テストで受入基準を満たせてしまう**。
     実測（2026-10-12）: 12機能すべてが単体テスト付きで実装・自動マージされたのに、
     画面に繋がっていたのは1機能だけで、アプリは初期画面しか表示されなかった。
     残りの機能のコンポーネントは存在せず、作られたストアや通信層はどこからも import
     されていなかった。受入基準が「モジュールの振る舞い」だけだったことが原因。
   - 受け入れ基準のうち**各機能につき最低1件は、この導線をたどって確認できる形**で書く。
8. # 前提と未決事項
   - **ヒアリングされていない事項を暗黙の仮定にしない**。表形式で:
     | # | 前提/未決事項 | 現在の扱い（仮定した値） | 決める人 | 決める期限 |
   - 非機能要件の数値、外部サービスの可用性、法令・権利関係、運用体制など、
     「本当は確認すべきだが確認していない」ものを必ず列挙する。1件も無い場合は
     「無し」と書くのではなく、何を確認したのかを書く。
9. # スコープ外（今回作らないものを明記）
`;
const FORMER_DESIGN_ADR = `
## design（設計書）に必ず含めるセクション（この順序）
1. # アーキテクチャ概要（構成図をテキスト/Mermaidで・各層の責務）
2. # 技術スタック（確定技術 + バージョン + 各選定理由）
   - 表形式: | 区分 | 技術 | バージョン | 選定理由 |
   - 選定理由は**このアプリの要件に紐づける**。「型安全」「エコシステムが充実」のような
     どのアプリにも当てはまる一般論は禁止。どの機能要件[F-xx]・非機能要件を満たすために
     必要なのかを書く（例: ❌"高速だから" → ✅"[F-03]の類似検索を単一DBで満たすため"）。
   - アプリ固有の要件（全文検索・ベクトル検索・リアルタイム配信・オフライン動作・
     ジョブキュー・課金・マルチテナント分離・大容量ファイル等）がある場合、それを
     担う技術を**明示的に選ぶ**。汎用の3点セット（フレームワーク+DB+言語）で済ませない。
3. # ディレクトリ構成（実際のツリーをコードブロックで）
4. # データモデル（主要エンティティ・属性・型・リレーション。可能ならPrisma/SQLスキーマ例）
5. # API設計（エンドポイント・メソッド・リクエスト/レスポンス例。機能IDと対応付け）
6. # 主要処理フロー（重要ユースケースのシーケンスを箇条書き/Mermaidで）
7. # エラーハンドリング/バリデーション方針
8. # 環境変数（.env.example形式の一覧）

## adr（技術選定記録 / Architecture Decision Records）
設計書には「何を選んだか」しか残らない。ADRには**なぜそれを選び、何を捨てたか**という
思考プロセスを残す。将来の担当者が「なぜこうなっているのか」を再調査せずに判断できること、
および前提が変わったときに決定を覆せることが目的。

構成:
1. 冒頭に \`# 技術選定記録 (ADR)\` と決定サマリ表
   | # | 決定 | 選択 | 主な代替案 | ステータス |
2. 以降、決定ごとに \`## ADR-0001: <決定の主題>\` 形式で5〜8件。
   **各決定に以下の全項目を書く（1項目1〜2文で簡潔に）**:
   - **ステータス**: 採用 / 条件付き採用
   - **文脈**: この決定を左右した**このアプリ固有の**要件。該当する機能ID[F-xx]または
     非機能要件を必ず引用する。
   - **決定**: 選んだ技術とバージョン。design.mdの技術スタック表と**完全に一致させる**。
   - **検討した代替案**: 2つ以上。実在する具体的な製品・手法名を挙げる
     （❌"他のDB" → ✅"MongoDB 7 / Firestore"）。
   - **却下理由**: 代替案ごとに、**このアプリの文脈で**なぜ不足するのか。
     一般論（「スケールしない」等）ではなく、どの要件を満たせないかを書く。
   - **トレードオフ**: この選択で**失うもの・引き受けるリスク**を正直に書く。
     「デメリットなし」は禁止。運用コスト・学習コスト・ベンダーロックイン等。
   - **撤回条件**: どんな事実が観測されたら再検討するか（例: 「月間イベントが1億件を
     超えたら」「レイテンシp95が500msを超えたら」）。

対象とすべき決定（該当するものを優先。自明なもの=「TypeScriptを使う」等は書かない）:
- アプリ固有の中核機能を担う技術（検索・推論・配信・解析など、そのアプリの独自価値の源泉）
- データストアの選択（+ 必要なら拡張・副系の選択理由）
- 認証/認可方式とテナント分離の方式
- 同期処理か非同期処理か（ジョブキュー/ワーカーの要否）
- 配信形態（Web / PWA / ネイティブ / デスクトップ）とその理由
- ホスティング・インフラ構成
- 外部APIへの依存とその代替可能性
`;
const FORMER_CLAUDE_MD = `
## claude_md（CLAUDE.md / エージェント行動規範）に必ず含めるセクション
1. # Project Overview（アプリ名・1行コンセプト・関連ドキュメントへの参照: docs/requirements.md, docs/design.md, docs/adr/0001-architecture-decisions.md）
3. # Coding Rules（命名規則・禁止パターン・❌NG例付き）
4. # Testing Policy（レイヤー別・ツール・カバレッジ目標）
6. # Claude Behavior（最重要・最も詳細に）:
   - 実装前に設計提案が必要なケース（DBスキーマ変更・新API・認証フロー変更）
   - **ADRに記録された技術を別の技術に置き換える実装は禁止**。必要な場合は新しいADRを
     追記して承認を得る（撤回条件を満たしたかを明示する）。
   - 不明点は仮定で進めず必ず質問する
   - テスト・ドキュメントも同時に更新する
   - 禁止行動（本番DB操作・APIキーハードコード・承認なしのスキーマ変更）
   - 「実装前・実装中・実装後」のチェックリスト
`;
const FORMER_SCAFFOLD = `
## scaffold（プロジェクト雛形）
ドキュメントだけではエージェントは着手できない。**\`pnpm install\`（または該当のパッケージマネージャ）が
そのまま通り、lint / typecheck / test / build のコマンドが「0件でも成功する」状態**のファイル一式を出力する。
これは設計書の「ディレクトリ構成」「技術スタック」と**完全に一致**させること。

必ず含めるもの:
- ルートの \`package.json\`（scripts に dev / lint / typecheck / test / build を定義。モノレポなら
  ワークスペース定義ファイルも）
- TypeScript 設定（\`tsconfig.json\` / 必要なら \`tsconfig.base.json\`）
- lint / format 設定、テストランナー設定
- \`.gitignore\`（\`node_modules\`、ビルド出力、\`.env\` を必ず含める）
- \`.env.example\`（設計書の「環境変数」と一致させる）
- パッケージごとの \`package.json\` と、**各パッケージに1つだけ**エントリのスタブ
  （例: \`src/index.ts\` に \`export {};\` 程度。機能は実装しない）
- テストが0件で失敗する設定の場合は、各パッケージに**通ることが自明なテスト1本**だけ置く

守るルール:
- パスは**プロジェクト相対のみ**。先頭の \`/\`、\`C:\` のようなドライブ、\`..\` は禁止。
- \`docs/\`、\`.claude/\`、\`.git/\`、\`node_modules/\` 配下は出力しない（別途生成される）。
- **lockfile は出力しない**（インストール時に生成される）。
- 依存のバージョンは設計書の技術スタック表と一致させる。存在しないバージョンを書かない。
- ファイル数は**40個以内**、1ファイル 64KB 以内。機能実装・画面実装は含めない（土台のみ）。
- ネイティブビルドが必要な依存（prisma / argon2 等）を使う場合、pnpm なら
  \`onlyBuiltDependencies\` に明示する。
`;

const FORMER: [string, StageKey[]][] = [
  [FORMER_COMMON, ALL],
  [FORMER_REQUIREMENTS, ['requirements']],
  [FORMER_DESIGN_ADR, ['design']],
  [FORMER_CLAUDE_MD, ['claude_md']],
  [FORMER_SCAFFOLD, ['scaffold']],
];

describe('the sections the system writes are not asked for', () => {
  it('drops the two CLAUDE.md items', () => {
    expect(STAGE_PROMPTS.claude_md).not.toContain('2. # Development Commands');
    expect(STAGE_PROMPTS.claude_md).not.toContain('5. # Git Policy');
  });
});

describe('every line of the former prompt survives in its stage', () => {
  it.each(FORMER)('%#', (text, stages) => {
    const lines = text.split('\n').filter((l) => l.trim().length > 0);
    expect(lines.length).toBeGreaterThan(10);
    for (const stage of stages) {
      const missing = lines.filter((l) => !STAGE_PROMPTS[stage].includes(l));
      expect(missing).toEqual([]);
    }
  });
});
