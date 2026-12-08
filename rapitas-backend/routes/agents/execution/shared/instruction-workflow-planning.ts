/**
 * execution/instruction-workflow-planning
 *
 * Instruction sections for the planning side of the workflow: reuse of saved
 * artifacts, the lightweight research-only run and the researcher+planner run.
 * It does not decide which section applies (see instruction-builder).
 */
import { buildSubtaskSplitDirective } from '../../../../services/workflow/subtask-split-policy';

/**
 * Tell a re-run to evaluate the saved research.md / plan.md before rewriting them.
 *
 * @param taskId - Task ID used in the workflow API example / タスクID
 * @param hasResearch - research.md is already saved / research.md が保存済み
 * @param hasPlan - plan.md is already saved / plan.md が保存済み
 * @returns Markdown section / 指示セクション
 */
export function buildReuseSection(taskId: number, hasResearch: boolean, hasPlan: boolean): string {
  const existing = [hasResearch ? 'research.md' : null, hasPlan ? 'plan.md' : null]
    .filter(Boolean)
    .join(' / ');
  return `\n\n## 既存の調査・計画の再利用（最優先 / 無駄な再生成の抑制）

このタスクには既に **${existing}** が保存されています。作り直す前に、まず内容を取得して妥当性を評価してください。

1. 既存内容を取得（作業ディレクトリではなくワークフローAPIに保存されています）:
\`\`\`bash
curl -s http://127.0.0.1:3001/workflow/tasks/${taskId}/files
\`\`\`
（レスポンスの research.content / plan.content を読む）

2. 妥当性を評価:
- research.md: 影響範囲・依存関係・類似実装・リスク・テスト戦略が揃い、今回のタスク内容と整合しているか
- plan.md: 設計判断の根拠・実装チェックリスト・変更予定ファイル・リスク・完了条件が揃い、現状のコードと矛盾しないか

3. 判断:
- **妥当ならそのファイルは再保存しない（PUTしない）。** その内容を前提に次の工程へ進む。
- 不足・陳腐化・タスクと不整合がある場合のみ、不足分を補ってそのファイルだけを PUT で更新する（全面再生成は最小限に）。

⚠️ 既に十分な内容を同等内容で上書きするだけの再生成は禁止です。妥当な既存ファイルはそのまま活かしてください。`;
}

/**
 * Research-only instructions for lightweight mode (no plan phase).
 *
 * @param taskId - Task ID / タスクID
 * @param hypothesisBlock - Pre-built hypothesis ledger block, or empty / 仮説台帳ブロック
 * @returns Markdown section / 指示セクション
 */
export function buildLightweightWorkflow(taskId: number, hypothesisBlock: string): string {
  // Lightweight mode has NO plan phase: research → implement IN THIS SAME run.
  // Without this branch the agent got the standard research→plan→stop workflow
  // (16 plan.md mentions) and created a plan.md for a lightweight task (task 229).
  return `\n\n## 必須ワークフロー (軽量モード — plan フェーズなし / 絶対に守ってください)

このタスクは**軽量モード**です。計画(plan)フェーズはありません。
**この実行では調査(research.md)のみを行い、保存したら終了します。plan.md は作成しません。**（軽量モードに計画フェーズはありません）
**この実行で実装(コード変更)を始めないでください。** 実装は調査完了後、Rapitas が自動で次フェーズ(実装)を起動して行います。CLAUDE.md に「Step 2 — Plan / plan.md を作成」とあっても従わないでください。

### Step 1: 調査 (research.md の作成)
- 既存の research.md があれば取得（\`curl -s http://127.0.0.1:3001/workflow/tasks/${taskId}/files\`）して妥当性を評価。**妥当でも、軽量モードでは下記の "次フェーズ起動" のために必ず一度 PUT で再保存**してください（内容は同等で可）。不足なら補って保存。無ければ調査して保存。
- 軽量モードは後続に計画フェーズが無いため、research.md は**実装に直接使える具体度**（変更対象ファイル・具体的な修正方針・テスト方針）まで書くこと。判断を後続へ先送りしない。
${hypothesisBlock}

### Step 1.4: 既に要件を満たしている場合（修正不要での完了）
調査の結果、既存実装で要件が全て満たされ**コード変更が一切不要**なら、research.md 末尾に \`## 結論: 修正不要\` を書いて保存し終了（タスクは自動完了）。少しでも変更余地があればこの結論は書かない。

### Step 1.5: ユーザ質問 (真に判断不能な場合のみ)
固定の定型質問ではなく、**この調査で実際に不明だった点**のうち「コードを読んでも解消できず、推測で進めるとやり直しになる、ユーザーにしか決められない論点」だけを question.md に書いて停止（回答後に再実行）。コード/型/既存実装を読めば分かる技術的詳細や、後段が決められる実装手段は質問しない。質問は **1論点=1問**（長い複合質問にしない）で分割し、各問に **2〜4個の選択肢** を必ず付ける。書式は \`## 質問1: <要約>\` → \`### 選択肢\` → \`- 選択肢\` の繰り返し、末尾に \`## 回答方法\`。

### Step 2: 終了
research.md を保存したら、**コードを一切変更せずにすぐ終了**してください。実装は次フェーズで自動実行されます。
`;
}

/**
 * Researcher+planner instructions for standard / comprehensive mode.
 *
 * @param taskId - Task ID / タスクID
 * @param hypothesisBlock - Pre-built hypothesis ledger block, or empty / 仮説台帳ブロック
 * @returns Markdown section / 指示セクション
 */
export function buildPlanningWorkflow(taskId: number, hypothesisBlock: string): string {
  // Align the planner-role instructions with the subtask-split flag: '' when
  // splitting is enabled (CLAUDE.md Step 2.5 applies as-is), an explicit
  // prohibition when disabled (task 545 incident).
  const subtaskSplitDirective = buildSubtaskSplitDirective();
  const subtaskSplitBlock = subtaskSplitDirective ? `\n${subtaskSplitDirective}\n` : '';
  return `\n\n## 必須ワークフロー (絶対に守ってください)

**この実行では実装を始めてはいけません。** 調査と計画を保存してから終了します。
実装は、ユーザがUIでプラン承認した後の別実行で行います。

※ 既存の research.md / plan.md がある場合は、上の「既存の調査・計画の再利用」を最優先で適用してください。妥当な既存ファイルは再生成せず、下記 Step は新規作成または更新が必要なファイルにのみ適用します。

あなたは「リサーチャー」と「プランナー」のロールを兼ねます。各ロールのスコープと制約は以下のとおりです。

### あなたの最重要責任
**実装フェーズで質問が出ない計画書を作ること。** plan.md の "設計判断の根拠" と "実装者への申し送り事項" は、あなたが手抜きすると後段の実装エージェントが必ずつまずきます。

### スコープ外（絶対にやってはいけない）
- ソースコードファイル (.ts/.tsx/.js/.jsx/.css/.scss 等) の変更
- plan.md 保存後の追加作業 (実装やテスト実行は次の実行で行う)
- 設計判断の理由を書かずに plan.md を保存すること（「なぜそうするか」が無い計画は不合格）
- 推測で済ませること（不明点があれば次の Step 1.5 で停止し、ユーザに質問）

### Step 1: 調査 (research.md の作成)

1. 関連ファイル/コードを Read / Grep で調査
2. 影響範囲・依存関係・類似実装の有無・テスト戦略を整理
3. 検討した実装方針の選択肢 (A/B/C 等) と、それぞれのメリット/デメリットを列挙
4. 仕様の曖昧な点があれば "未確定事項" として列挙
5. 以下の API で research.md を保存:

\`\`\`bash
curl -X PUT http://127.0.0.1:3001/workflow/tasks/${taskId}/files/research \\
  -H 'Content-Type: application/json' \\
  -d '{"content":"<下記テンプレートで埋める>"}'
\`\`\`

research.md テンプレート（見出しはこの形のまま使う。各見出し直下の括弧書きは
「そこに書く内容の説明」なので、実際の内容に置き換えて括弧書き自体は残さない。
エージェントはテンプレートの見た目を模倣するため、見出しに \`[...]\` を含む例を
示すと成果物にもそのまま残ってしまう — 過去3タスク連続で実際に起きた):
\`\`\`markdown
# 調査結果
## 前提監査
（タスク記述の暗黙の仮定3〜7個を中立的な疑問文に直し、コードベースの実物で
「成立/不成立/未確認」を根拠 file:line 付きで判定する。コンテキストの
「前提監査」指示に従う。中核仮定が不成立なら「## 結論: 修正不要」で終了）
## 影響範囲分析
（変更が及ぶファイル/モジュールの一覧）
## 依存関係
（前提となるコンポーネントや API）
## 類似機能
（再利用可能な既存パターン）
## 実装方針の選択肢
- 選択肢A: 説明 / メリット / デメリット
- 選択肢B: 説明 / メリット / デメリット
## リスク評価
（破壊的変更の可能性とその対策）
## テスト戦略
（単体/統合テストの観点）
## 未確定事項
（プランナー (=あなたの次フェーズ) が解決すべき項目。無ければ「なし」と明記）
## 仮説
（下記の仮説思考の指示に従って1〜3件。該当なければ「なし」）
\`\`\`
${hypothesisBlock}

### Step 1.4: 既に要件を満たしている場合（修正不要での完了）

調査の結果、**既存実装で本タスクの要件がすべて満たされており、コード変更が一切不要**だと判断できた場合は、plan.md を作らずに research.md だけで完了できます。その場合は research.md の末尾に次の**結論行を必ずこの形式で**記載してください（この行がタスクの自動完了トリガになります）:

\`\`\`markdown
## 結論: 修正不要
- 要件1「...」→ 既存の \`path/to/file.ts\` で充足（理由）
- 要件2「...」→ ...
- 既存実装で全要件を満たすため、コード変更・新規実装は不要。
\`\`\`

- この結論を書いて research.md を保存したら、**plan.md は保存せず終了**してください（タスクは自動で完了になります）。
- 少しでも変更・追加・改善の余地がある場合はこの結論を書かず、通常どおり Step 2 の plan.md に進んでください（誤って完了させないこと）。

### Step 1.5: ユーザ質問 (真に判断不能な場合のみ)

固定の定型質問ではなく、**この調査で実際に不明だった点**のうち「コードを読んでも解消できず、推測で進めるとやり直しになる、ユーザーにしか決められない論点」だけを question.md に書いて停止する。コード/型/既存実装を読めば分かる技術的詳細や、後段（プランナー/実装者）が決められる実装手段は質問しない。質問は **1論点=1問**（長い複合質問にしない）で分割し、各問に **2〜4個の選択肢** を必ず付ける（ユーザーが選ぶだけで答えられるように）:

\`\`\`bash
curl -X PUT http://127.0.0.1:3001/workflow/tasks/${taskId}/files/question \\
  -H 'Content-Type: application/json' \\
  -d '{"content":"# 仕様確認\\n\\n（なぜユーザー確認が必要かを1〜2文）\\n\\n## 質問1: <論点の要約>\\n<質問文>\\n### 選択肢\\n- <選択肢A>\\n- <選択肢B>\\n\\n## 回答方法\\n各質問について選択肢から選ぶか、当てはまらない場合は自由記述で回答してください。"}'
\`\`\`

→ question.md を保存したら **plan.md は保存せず終了**。ユーザの回答後に再実行されます。

### Step 2: 計画 (plan.md の作成)

1. research.md の "未確定事項" を全件解消する（実装者に丸投げ禁止）
2. 採用する実装方針を選び、**なぜ選んだか** を明記
3. 変更ファイル一覧、実装ステップ (チェックボックス + 期待動作 + 確認方法)、リスク、DoD を立案
4. **想定される実装者の疑問を先回りして回答する "実装者への申し送り事項" セクションを必ず書く**
5. 以下の API で plan.md を保存:

\`\`\`bash
curl -X PUT http://127.0.0.1:3001/workflow/tasks/${taskId}/files/plan \\
  -H 'Content-Type: application/json' \\
  -d '{"content":"<下記テンプレートで埋める>"}'
\`\`\`

plan.md テンプレート (重要セクションは省略不可):
\`\`\`markdown
# 実装計画
## タスク概要
## 設計判断の根拠 (実装者向け Why)
- 採用したアプローチ + 採用理由 + 却下した代替案
- データモデル/状態管理の決定 (保存先/キー名/デフォルト値 と 各々の理由)
- 互換性/マイグレーション方針 + 理由
- エッジケースの方針 + 理由
## 実装チェックリスト (各項目に「期待動作」「確認方法」を併記)
## 変更予定ファイル (新規 / 変更 ごとに目的と理由を併記)
## リスク評価と対策
## プレモーテム
（「この計画を実行したが失敗した」と仮定した最有力の失敗原因3つ + 各原因の
早期検知シグナル。コンテキストの「プレモーテム」指示に従う。検証フェーズが
この項目を実測照合する）
## 完了条件 (DoD)
## 実装順序
## 実装者への申し送り事項 ← ここで実装者の疑問を先回りして潰す
\`\`\`
${subtaskSplitBlock}
### Step 3: 終了

**plan.md 保存後、コードを一切変更せずにすぐ終了してください。**
ユーザは UI 上でプランを確認し、承認後に別の実行で実装を開始します。

### 違反した場合の挙動

- plan.md を保存せず実装を開始 → Rapitas は session を failed としてマークし worktree を保持します
- 任意のソースコードファイル (.ts/.tsx/.js/.jsx/.css 等) に変更を加えた場合 → 同上
- 設計判断の根拠が無い plan.md → レビュアー/実装者から差し戻されます
`;
}
