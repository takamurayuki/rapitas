# 画面の点検項目（使いやすさとアクセシビリティ）

モックを作る時と、出来上がりを確認する前に使う共通の項目。各リポジトリのデザインの文書と食い違う場合は、そのリポジトリの文書を優先する。各行は原文の要約で、詳しくは出典を読む。

## WCAG 2.2

- 文字と背景のコントラストは4.5:1以上、大きな文字は3:1以上にする。出典: https://www.w3.org/TR/WCAG22/#contrast-minimum
- ボタンや入力欄の境界と状態の表示は、隣り合う色と3:1以上の差をつける。出典: https://www.w3.org/TR/WCAG22/#non-text-contrast
- 情報や状態を色の違いだけで伝えない。出典: https://www.w3.org/TR/WCAG22/#use-of-color
- すべての操作をキーボードだけで行えるようにする。出典: https://www.w3.org/TR/WCAG22/#keyboard
- キーボードで操作中の位置（フォーカス）が見えるようにする。出典: https://www.w3.org/TR/WCAG22/#focus-visible
- 押せる場所は24×24 CSS px以上にするか、周りに十分な間隔を空ける。出典: https://www.w3.org/TR/WCAG22/#target-size-minimum
- 幅320 CSS pxでも、横スクロールなしで内容と操作が使えるようにする（表や図など2次元の配置が要るものを除く）。出典: https://www.w3.org/TR/WCAG22/#reflow
- 入力を求める欄には、ラベルか説明を付ける。出典: https://www.w3.org/TR/WCAG22/#labels-or-instructions
- 入力の誤りは、どの項目が何の誤りかを文章で示す。出典: https://www.w3.org/TR/WCAG22/#error-identification

## ニールセンの10のユーザビリティの原則

- 今何が起きているか（処理中、保存済み、失敗）を、すぐに画面で知らせる。出典: https://www.nngroup.com/articles/ten-usability-heuristics/#toc-1-visibility-of-system-status-1
- 内部の用語ではなく、利用者が普段使う言葉と順序で示す。出典: https://www.nngroup.com/articles/ten-usability-heuristics/#toc-2-match-between-the-system-and-the-real-world-2
- 誤って始めた操作は、取り消すか抜け出せるようにする。出典: https://www.nngroup.com/articles/ten-usability-heuristics/#toc-3-user-control-and-freedom-3
- 同じ意味の言葉、見た目、操作は画面全体でそろえ、一般的な慣習に合わせる。出典: https://www.nngroup.com/articles/ten-usability-heuristics/#toc-4-consistency-and-standards-4
- 誤りが起きにくい作りにし、取り返しにくい操作は実行前に確かめる。出典: https://www.nngroup.com/articles/ten-usability-heuristics/#toc-5-error-prevention-5
- 利用者に覚えさせず、必要な選択肢や情報をその場に見せる。出典: https://www.nngroup.com/articles/ten-usability-heuristics/#toc-6-recognition-rather-than-recall-6
- 慣れた人向けの近道は、初めての人の邪魔にならない形で用意する。出典: https://www.nngroup.com/articles/ten-usability-heuristics/#toc-7-flexibility-and-efficiency-of-use-7
- 目的に関係の薄い情報や装飾を置かない。出典: https://www.nngroup.com/articles/ten-usability-heuristics/#toc-8-aesthetic-and-minimalist-design-8
- エラーは平易な言葉で原因と直し方を示し、符号だけを出さない。出典: https://www.nngroup.com/articles/ten-usability-heuristics/#toc-9-help-users-recognize-diagnose-and-recover-from-errors-9
- 説明が要る場所では、その場で短い手引きを読めるようにする。出典: https://www.nngroup.com/articles/ten-usability-heuristics/#toc-10-help-and-documentation-10

## デジタル庁デザインシステム

- 本文と操作部品の文字は16 CSS px以上を基本にし、14 CSS px未満は原則使わない。出典: https://design.digital.go.jp/dads/foundations/typography/
- 読み物の本文の行の高さは、文字の大きさの1.5倍以上にする。出典: https://design.digital.go.jp/dads/foundations/typography/
- ボタンは重要度に応じて見た目を分け、色だけでなく形でも違いを示す。出典: https://design.digital.go.jp/dads/components/button/usage/
- ボタンは原則として無効化せず、押せない理由が分からない状態を作らない。出典: https://design.digital.go.jp/dads/components/button/
- 入力欄には欄の外に見えるラベルを置き、入力の条件や例は補足の文章で先に示す。出典: https://design.digital.go.jp/dads/components/input-text/usage/
- プレースホルダーをラベルや入力の説明の代わりにしない。出典: https://design.digital.go.jp/dads/components/input-text/usage/
- 必須か任意かは、色や記号だけでなく文字で示す。出典: https://design.digital.go.jp/dads/components/input-text/usage/
