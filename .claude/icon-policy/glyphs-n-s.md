# ICON POLICY — Established meanings (n-s)

Part of `.claude/ICON_POLICY.md` §3 (ESTABLISHED MEANINGS), split alphabetically by glyph name to avoid every new icon addition editing the same file (see task #675). Read `.claude/ICON_POLICY.md` first for the decision tree and how-to-check steps; this file is the reference table only.

| Glyph (lucide)            | Meaning                                  |
| ------------------------- | ---------------------------------------- |
| `ShieldAlert`             | 懸念の種別「セキュリティ」               |
| `PriorityIcon` (chevrons) | タスク/アイデアの優先度                  |
| `Scale`                   | 意思決定 / デシジョンジャーナル          |
| `SquareTerminal`          | 統合ターミナル                           |
| `SplitSquareHorizontal`   | ターミナルのペイン左右分割               |
| `SplitSquareVertical`     | ターミナルのペイン上下分割               |
| `Server`                  | バックエンドサーバー本体の状態 (agents SystemStatusPanel status pill) |
| `PlayCircle`              | いま実際に実行中のエージェント数 (SystemStatusPanel activeExecutions) |
| `Sprout`                  | 記憶の成長 (nav: /agents/memory)         |
| `Search`                  | 知識ブラウザ (nav: /knowledge)           |
| `Signal`                  | 記憶強度 (MemoryStrengthCard)            |
| `Sparkles`                | AI生成/おすすめ操作（分析実行・プロンプト最適化・イノベーションジョブ種別など、AIが生成/提案する操作全般） |
| `Percent`                 | エージェント稼働率（役割別・CLI別稼働率チャートカード。`Gauge`＝懸念種別パフォーマンスとは別概念） |
| `Settings`                | 設定を開く操作全般（設定ハブnavに加え、`TaskPreviewSection` のプレビュー設定モーダルを開くボタンでの再利用をユーザー承認済み — 同一概念「設定を開く」の正当な拡張。旧・エージェント管理/メモリ管理との3重使用は 2026-07-17 に解消） |
| `PanelBottom`             | 統合ターミナルを下部パネル表示（overlay）に戻す操作（TerminalTabBar。split表示への切替は `Columns2`） |
| `Pin` / `PinOff`          | ピン留め＝開いたまま維持（サイドナビの固定、quick-capture のフォーカス喪失時も閉じない — 同一概念の再利用） |
| `Sunrise`                 | 自律活動デイリーレポート（nav: /agents/daily-report。ページ見出し・バックログ定期ジョブ daily_report — 同一概念の再利用。注: /agents/growth＝成長台帳とはルート・グリフとも別） |
| `ScanSearch`              | 検出漏れ兆候の学習・レビュー（nav: /agents/miss-signatures、ページ見出し、バックログ定期ジョブ miss_ledger — 同一概念の再利用。注: `Search`＝知識ブラウザとは別概念） |
| `Rocket`                  | エージェント実行（タスク詳細の実行カード見出し `ExecutionSection`、タスク詳細上部のタブ `td-execution`、開発モード設定の「エージェント実行」タブ、アイデアの出所「エージェント実行」— 同一概念の統一。2026-11-17 に `Bot`/`Play` から移行。注: `Bot`/`BotOff`＝タスクカードの自動実行対象トグル、`PlayCircle`＝実行中エージェント数とは別概念） |
| `Radar`                   | プリフライトprobeメトリクス（フェーズ遷移前probeのターゲット別成功率・レイテンシ集計。`ProbeMetricsPanel` ヘッダー） |
| `Stethoscope`              | LLMエラー診断（信頼度スコア付き診断結果パネル、`ErrorDiagnosisPanel` ヘッダー。注: `src/components/category/icons` 等のカテゴリアイコンピッカー登録は中立的な再掲で対象外） |
| `PowerOff`                | 通知の種別「自動実行: 新規起票がないため停止」（`NotificationBell` の auto_run_idle_stopped — 枯渇アイドルタイマー満了による auto-run 停止。注: `TimerOff`＝時間上限による単一タスク停止、`CheckCircle2`＝全タスク完了とは別概念） |
| `ShieldHalf`              | PR リスク予測（バックログ定期ジョブ `pr_risk_review` — マージ後72h以内のロールバック/本番重大障害を失敗とするPRリスクスコアの月次精度レビュー。注: `ShieldAlert`＝懸念の種別「セキュリティ」とは別概念） |
| `PiggyBank`               | AI利用の予算計画（nav: /agents/usage-budget のページ見出し・メトリクス画面からのリンク、予算到達の確認ダイアログ、通知の種別 usage_budget_threshold — 同一概念「AI利用予算」の再利用。注: `src/components/category/icons` のカテゴリアイコンピッカー登録は中立的な再掲で対象外） |
| `Siren`                   | 通知の種別「カナリアトークン使用検知」（`NotificationBell` の canary_triggered — 隔離環境に置いたダミー認証情報が使われた警報。`TriangleAlert`＝エージェントエラーとは別概念） |
| `Signpost`                | ラピの「計画を立てる」ロードマップモード（ラピの会話の振り分け注記のグリフ — 入力欄から到達するモード） |
| `SquarePen`               | ラピの新しい会話を始める（パネル上部の会話タイトル横のボタンと、会話の切り替え一覧の先頭項目 `RapiSpaceSwitcher` — 同一概念の再利用。注: `MessageSquarePlus`＝エージェントへの追加指示、`Pencil`＝タスクの変更とは別概念） |
| `OctagonAlert`            | 通知の種別「ブロックされたタスク／テーマの対応待ち」（auto_run_all_blocked, blocked_escalation, blocked_escalation_needs_answer）。ラピの「要対応」モード（会話の振り分け注記の watch — 手当てが要るバックログの一覧）も同一概念「対応待ち」の再利用。ICON_POLICY.md §3 のインライン表から本ファイルへ移行済み |
| `NotebookPen`             | ノート（/notes ページ見出し、タスク詳細の `NoteLinksSection`、およびコパイロットパネルのラピの返答下の「ノートに保存」操作 `SaveToNoteButton` — 同一概念「ノート」の再利用。保存済みも同じグリフで文言のみ切り替える） |
| `RefreshCw` | 通知の種別「GitHub同期完了」（github_sync_complete。`NotificationBell`、#1510。同期・再読み込みの慣用の再利用） |
| `Play` | 中断・一時停止したものの再開（`ExecutionItem` の中断した実行の再開ボタン、`MilestoneCard` の再開、通知の種別「エージェント実行の再開」agent_execution_resumed、通知の種別「CI の修正の割り込みで保留したタスクの再開」auto_run_ci_repair_resumed — 同一概念「再開」の再利用。`PlayCircle`＝実行中とは別概念。旧・通知での `RotateCw` は「サーバー再起動」「画像の回転」と重なるため移行） |
| `ShieldCheck` | 通知の種別「承認完了」（approval_completed。`NotificationBell`、#1510。`BadgeCheck`＝承認リクエストとは別概念） |
| `PanelTopClose` / `PanelTopOpen` | ホームのフィルター全体を隠す／表示する（`HomeCategoryFilter` の「隠す」、`HomeFilterSummary` の「フィルターを表示」。注: `PanelBottom`＝ターミナルの下部パネル表示、`ChevronsUp`＝優先度とは別概念） |
| `Replace` | ワークフロー状態の手動変更（タスク詳細のワークフロー欄の「状態を変更」ボタンと確認ダイアログ `WorkflowStatusChange`。`ArrowLeftRight`＝左右の位置の入れ替えとは別概念） |
| `Pilcrow` | ノートの装飾ツールバーの「本文」（見出しを解除、`WysiwygToolbar`、#1551） |
| `Quote` | ノートの装飾ツールバーの「引用」（`WysiwygToolbar`、#1551） |
| `Shapes` | ノートの装飾ツールバーの「ダイアグラム挿入（Mermaid）」（`WysiwygToolbar`、#1551。`Workflow`＝実行可視化ダッシュボードとは別概念） |
| `SquareCheckBig` | ノートの装飾ツールバーの「チェックリスト」（`WysiwygToolbar`、#1551。`CircleCheckBig`＝一括選択の「すべて選択」、`ListTodo`＝サブタスクとは別概念） |
| `SquareCode` | ノートの装飾ツールバーの「コードブロック挿入」（`WysiwygToolbar`、#1551） |
| `SquarePause` | CI の修正の割り込みによる保留（`TaskCardAutoRunQueueBadge` の保留バッジと `CiRepairHoldBanner`、通知の種別「CI の修正の割り込みによる保留」auto_run_ci_repair_parked — 同一概念の再利用。`CirclePause`＝節目カードの「休止する」、`PauseCircle`＝日次レポートの満足状態、`Hourglass`＝承認待ち、`ClockArrowUp`＝CI 待ちとは別概念） |
