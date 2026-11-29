# ICON POLICY — Established meanings (t-z)

Part of `.claude/ICON_POLICY.md` §3 (ESTABLISHED MEANINGS), split alphabetically by glyph name to avoid every new icon addition editing the same file (see task #675). Read `.claude/ICON_POLICY.md` first for the decision tree and how-to-check steps; this file is the reference table only.

| Glyph (lucide)            | Meaning                                  |
| ------------------------- | ---------------------------------------- |
| `Wrench`                  | 懸念の種別「リファクタ」                 |
| `UserCog`                 | エージェント管理 (nav: /agents)          |
| `Waves`                   | ワーカー健全性の逸脱スクリーニング（/agents/metrics の WorkerHealthCard 見出し、通知の種別「ワーカー健全性の逸脱」worker_health_deviation — 同一概念の再利用。注: `Activity`＝指標ページ概要カード、`Gauge`＝懸念種別パフォーマンスとは別概念） |
| `Waypoints`               | 計画と実行の逸脱タイムライン（`DeviationTimeline` 見出し。宣言した計画と実際の操作の乖離経路を表す。注: `Route`＝タスク提案の推奨アプローチ、`GitCompare`＝ドライラン差分比較とは別概念。同カード内の『計画が曖昧』警告は既存の警告表示 `TriangleAlert` を同一概念として再利用。カテゴリアイコンピッカー(`home-travel.ts`)の登録は中立的な再掲で対象外） |
| `Ungroup`                 | グループからの解放（アプリ内ブラウザのタブグループ: タブ単体の「グループから削除」`TabStripTab`、グループ全体の「グループを解除」`TabGroupChip`。どちらもページは閉じずに所属だけ外す同一概念。注: `Trash2`＝グループ自体の削除、`X`＝グループのタブを閉じる、とは別概念） |
| `Unlink`                  | 紐づけを外す（ノートとタスクの関連解除 `NoteLinksSection`、ノート本文のインラインリンク削除 `InlineLinkPopup` — いずれも「結び付きだけを切り、中身は残す」同一概念。既存実装で未登録だったグリフをインラインリンク追加時に正式登録。注: `Ungroup`＝タブ/ページのグループ所属解除、`Link2`＝ハイパーリンク挿入とは別概念） |
| `Undo2`                   | 直前の破壊的操作を取り消す（ラピのタスク片付けで削除した直後に出る「元に戻す」。ゴミ箱に退避したスナップショットから復元する操作 `TaskCleanup`。注: `Unlink`＝紐づけ解除、`Ungroup`＝グループ所属解除はどちらも「結び付きを外す」操作で、消したものを戻すこの概念とは別。`Trash2`＝削除そのものと対になる） |
| `UserPlus`                | 新規アカウント作成（`/auth/register` ページ見出し・送信ボタン、およびヘッダのユーザーメニューからの導線 `header-toolbar` — 同一概念の再利用。注: `UserPen`＝ラピに渡す自己紹介の編集、`UserCog`＝エージェント管理とは別概念。カテゴリアイコンピッカー(`navigation-people.ts`)の登録は中立的な再掲で対象外） |
| `UserRound`               | カレンダー共有の相手（相手選択 `CalendarPersonPicker`、個人設定の共有カード `CalendarShareCard` 見出し — どちらも「カレンダーを見せる/見せてもらう相手」という同一概念。注: `Users`＝稼働エージェント数(`MetricsOverviewCards`)、`User`＝自分のアカウントメニュー(`header-toolbar`)、`UserPen`＝自己紹介とは別概念） |
| `UserPen`                 | 個人設定＝ラピに渡す自己紹介（`/settings/personal` ページ見出し、設定カード `RapiProfileCard` 見出し、ヘッダのユーザーメニューからの導線 `header-toolbar` — いずれも「あなた自身についての情報」という同一概念の再利用。既存実装で未登録だったグリフを #1275 で正式登録。注: `UserPlus`＝新規アカウント作成、`UserCog`＝エージェント管理とは別概念） |
| `ThumbsUp` | 通知の種別「PR承認」（pr_approved。`NotificationBell`、#1510） |
| `Timer` | 通知の種別「ポモドーロ完了」（pomodoro_completed。`NotificationBell`、#1510。ポモドーロ全般の既存意味の再利用） |
| `UserCheck` | 通知の種別「タスクの担当割り当て」（task_assigned。`NotificationBell`、#1510） |
| `Table` | ノートの装飾ツールバーの「テーブル挿入」（`WysiwygToolbar`、#1551） |
| `Underline` | ノートの装飾ツールバーの「下線」（`WysiwygToolbar`、#1551） |
| `Telescope` | ラピのチャットでの状況の確認（枠のタスク・保留の理由・回答待ちの質問・CI・差し戻しの回答カード `StatusAnswerCard` と、その行き先 `status` のモードアイコン、#1604。`Radar`＝プリフライトprobeメトリクス、`OctagonAlert`＝見守り(watch)とは別。カテゴリアイコンピッカーの登録は中立的な再掲） |
