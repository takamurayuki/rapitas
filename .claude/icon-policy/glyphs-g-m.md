# ICON POLICY — Established meanings (g-m)

Part of `.claude/ICON_POLICY.md` §3 (ESTABLISHED MEANINGS), split alphabetically by glyph name to avoid every new icon addition editing the same file (see task #675). Read `.claude/ICON_POLICY.md` first for the decision tree and how-to-check steps; this file is the reference table only.

| Glyph (lucide)            | Meaning                                  |
| ------------------------- | ---------------------------------------- |
| `Lightbulb`               | アイデア (idea box / an idea) — 許可パスは `/ideas` に加え、同一概念の正当な再利用として `memo-section`（メモ種別「アイデア」バッジ）、`rapitas-frontend/src/components/category/icons`（アイコンピッカー登録）、`rapitas-frontend/src/components/header/header.tsx`（/ideas へのnavリンク）、`quick-capture`（グローバルショートカットのアイデア即時投入ポップアップ）を明示許可（`eslint-rules/icon-policy-map.mjs`） |
| `Inbox`                   | 「バックログ」ナビ群                     |
| `Layers`                  | 複雑度「詳細」                           |
| `ListTodo`                | サブタスク                               |
| `ListPlus`                | タスク作成 / タスク起票 (task_created、quick-capture のタスクモードタブ — 同一概念の再利用) |
| `ListChecks`              | 提案タスクの完了条件バレット（旧 `TaskSuggestionDetail` — 未使用のため #1403 で削除。この意味でグリフを使う画面は現在ない） |
| `Globe`                   | スコープ「グローバル」                   |
| `LayoutDashboard`         | ダッシュボード (nav: /dashboard)         |
| `LayoutList`              | タスク分類グループ (nav: category/theme/label umbrella) |
| `Layers3`                 | 自動実行キューの積み上げ件数 (SystemStatusPanel queueDepth) |
| `Library`                 | 知識ベース (nav: /knowledge グループ; 知識関連の通知・サジェストパネルでの再利用も可) |
| `Info`                    | ヒント/提案バレット（AI分析・プロンプト最適化・学習プラン等の提案リスト先頭アイコン。`Lightbulb`＝アイデアと混同しないこと） |
| `Gauge`                   | 懸念の種別「パフォーマンス」（旧・複雑度「標準」との衝突は解消済み — 下記 Known collisions 参照） |
| `Gavel`                   | 敵対的レビュー判定（adversarial diff-review judge eval）カードタイトル |
| `LayoutTemplate`          | テンプレート設定（タスク詳細メニュー。テンプレート実体は `FileStack`） |
| `GitBranch`               | タスク詳細の「ワークフロー」セクション（`TaskWorkflowSection` カードヘッダー + quick-nav `td-workflow`。注: 同一glyphは実際のGitブランチ名フィールド/ピッカー(テーマ設定・ディレクトリピッカー等)でも多用されており、そちらは別の慣用（ブランチそのもの）として許容 — カード見出し文脈とフィールド文脈は視覚的に紛れないため） |
| `Goal`                    | ビジネス目標の入力（効率フロンティアの what-if 推奨フォーム `GoalForm` 見出し。注: `Target` とは別概念） |
| `IterationCw`             | 品質ループレビュー（バックログ定期ジョブ loop_review — 差し戻し指標の週次自己観測と停滞の自動起票。カテゴリアイコンピッカー登録は中立的な再掲で対象外） |
| `MonitorCheck`            | 本線 CI 監視（バックログ定期ジョブ ci_watch — 本線ブランチの赤ワークフローを懸念に自動起票） |
| `MessageSquareHeart`      | 週1回の前進の振り返り（通知の種別「振り返りのうながし」goal_reflection_prompt と、`GoalReflectionModal` のモーダル見出し — 同一概念の再利用。注: `MessageSquarePlus`＝エージェントへの追加指示、`NotebookPen`＝ノートとは別概念） |
| `MessageSquarePlus`      | エージェントへの追加指示（実行完了後の継続指示 `ContinuationForm`、および計画の修正依頼 `PlanRevisionRequest` — いずれも「走っている/走り終えたエージェントに文章で指示を足す」同一概念の再利用） |
| `LifeBuoy`                | リカバリーメトリクス（エージェント実行フォールバックの種別×戦略別 成功率/レイテンシ/コスト集計。`RecoveryMetricsPanel` ヘッダー） |
| `MoveUp`                  | リスト内の並び順を1つ上げる（AI利用予算の分類ルール一覧 `ClassificationRulesEditor` — 上にあるルールが優先。注: `ChevronUp`＝折りたたみ・優先度、`ArrowUp`＝ディレクトリピッカーの親フォルダへ移動とは別概念） |
| `GitGraph`                | 失敗の系譜図（nav: /agents/failure-lineage、ページ見出し・空状態。ERROR/WARN ログの推定再発連鎖と根本原因候補の可視化。注: `GitBranch`＝ワークフローセクション/ブランチ名、`GitCompare`＝ドライラン差分比較とは別概念） |
| `ListFilter`              | ラピの「タスクを探す」モード（ラピの会話の振り分け注記のグリフ — 条件で絞って数える。注: `Search`＝知識ブラウザ、`ScanSearch`＝検出漏れ兆候とは別概念） |
| `MessagesSquare`          | ラピの「対話」モード（旧・対話モード。2026-11-14 にタブと会話履歴チップを廃止して会話形式にしたため、ラピのパネルでは使っていない。2026-10-22 まで consult タブに付いていたが、グリフが「会話」を表していて「開いているタスク」を表していなかったため移設。注: `MessageSquarePlus`＝エージェントへの追加指示とは別概念） |
| `Locate`                  | ラピの「このタスク」相談モード（ラピの会話の振り分け注記のグリフ — いま開いている1件に照準を合わせる。注: `Crosshair`＝ウィザードの別用途、`ScanSearch`＝検出漏れ兆候、`Search`＝知識ブラウザとは別概念） |
| `LogIn`                   | ログイン（`/auth/login` ページ見出し・送信ボタン、およびヘッダのユーザーメニューからの導線 `header-toolbar` — 同一概念の再利用。既存の `LogOut`＝ログアウトと自然に対になる。ワークスペース分離の導入でアカウントに意味が生まれたため 2026-10-28 にヘッダ導線を復活させ、その際に正式登録） |
| `MonitorX`                | アプリ内ブラウザ（Web 版）で「このサイトはアプリ内での表示を許可していません」の案内カード（`BrowserWebFrames`）。注: `ShieldOff`＝権限確認スキップのトグルとは別概念 |
| `Mountain`                | ゴール（nav: /goals、ゴール一覧の見出し・空状態 — 同一概念の再利用。ゴール＝利用者側から見たプロジェクト。注: `Goal`グリフは pareto の最適化目標・CLAUDE.md 生成ウィザードで既に使われているため流用しない） |
| `Milestone`               | 節目（ゴールの段階。ゴール詳細の「節目」見出し・未達成の節目カード、ゴール一覧カードの「次の節目」、ラピのロードマップ下書きで節目ごとにステップをまとめる見出し `RoadmapPlanList` — 同一概念の再利用） |
| `Medal`                   | 節目の達成（ゴール詳細の「達成を確認」ボタン・確認ダイアログ・達成済みの節目カード — 本人が根拠を書いて確かめた達成。注: `Trophy`/`Award`＝今日のタスク進捗ウィジェットの達成演出とは別概念） |
| `Megaphone` | 通知の種別「システム通知」（system。`NotificationBell`、#1510。`Bell`＝未知タイプのフォールバックと区別するため） |
| `MessageSquareWarning` | 通知の種別「PRの変更依頼」（pr_changes_requested。`NotificationBell`、#1510。`MessageSquarePlus`＝エージェントへの追加指示とは別概念） |
| `Heading1` / `Heading2` / `Heading3` | ノートの装飾ツールバーの見出し1〜3（`WysiwygToolbar`、#1551） |
| `Highlighter` | ノートの装飾ツールバーの「ハイライト」（`WysiwygStyleMenus`、#1551） |
| `Link` | ノートの装飾ツールバーの「リンク挿入」（`WysiwygToolbar`、#1551） |
| `ListOrdered` | ノートの装飾ツールバーの「番号付きリスト」（`WysiwygToolbar`、#1551） |
| `ListTree` | ノートの装飾ツールバーの「箇条書き」（`WysiwygToolbar`、#1551。`List` は目次表示で使われているため別グリフ） |
| `Joystick` | ラピのチャットでの監督の操作（依存の追加・枠を空ける・タスクを止める確認カード `OperationConfirmCard` と、その行き先 `operate` のモードアイコン、#1604） |
| `LockKeyhole` | 削除できない固定の完了条件（ラピの監督粒度の下書き `SupervisorDraftSections` のテスト範囲・300行分割の2件、#1604。`Lock` はタスクのロック表示などで使われているため別グリフ） |
| `MessageSquareReply` | ラピのチャットからの質問への回答（確認カード `ReplyConfirmCard` と、その行き先 `reply` のモードアイコン、#1604。`MessageSquarePlus`＝エージェントへの追加指示とは別概念） |
