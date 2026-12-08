# 検証役のプロバイダーとプランの比較

調べた日: 2026-12-02（Gemini CLI の提供終了と Antigravity CLI の記述は 2026-12-08）。料金と上限は頻繁に変わるため、比較表の各行の末尾列に、調べた日と出典 URL を書いた。取得できなかった値は「不明」、出典は「未取得」と書き、推測では埋めていない。

> [!NOTE]
> 本書は調査であり、組み込みは行わない。置き換えの可否は、影の実行（最小 50 件、判定の一致率 98% 以上、差し戻し率が今以下、見逃した欠陥の数が今以下（欠陥単位で数え、定義上 0 件）の 4 条件。詳細は第 8 節）で決める。前の 3 条件は 1627 と同じ基準である。

## 1. 要約と推薦

結論は次の 4 点である。

- 実装（Claude）と別の会社で、rapitas の部品が既にあるのは Codex CLI（OpenAI）と Gemini CLI（Google）である。Gemini は `agentType` に登録済みで、能力定義では検証役（`verifier`）が得意な役割に入っている。残る不足は、認証、検証役としての役割設定、精度の実測である。Gemini CLI は 2026-06-18 に個人アカウント（無料、Google AI Pro、Ultra）への提供を終え、有料の API キーだけで使える（https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/ ）。影の実行での Gemini の比較には、後継の Antigravity CLI（`agy:<model>`、API キー認証）を使う。
- 費用削減の候補は、ChatGPT のプラン変更、低単価モデル、Gemini の有料 API の併用である。同一モデルの API 化も、キャッシュ量と出力量次第で比較結果が変わるため除外しない。現行契約との総額比較は未確定である。
- DeepSeek の公式プライバシーポリシーには、情報を機械学習モデルの訓練に使うことと、中華人民共和国のサーバーに保存することが書かれている。API 入力にそのまま当たるかは原文から判断できない。社内コードを送る可否が決まるまで、推薦に入れない。
- 手元の PC でオープンモデルを動かす案は採らない。この PC は 64 GB のメモリと内蔵 GPU（Intel HD 630、1 GB）のみで、4 コアの CPU を常時使えない方針とも合わない。

### 組み込みの推薦（上位 3 件）

推薦は自動利用の根拠を確認でき、Anthropic を使わない経路から選ぶ。導入順位であり、精度や機密コード送信の承認ではない。データ保持・所在地の未確認事項は第5節と第8節の導入条件に残す。API の費用欄は第6節の席 S1（差分レビュー）に、記録入力量を全て通常単価で当てた感度計算である。実際の総支払額や最低料金ではなく、キャッシュを含む比較は第6節の計算条件による。

| 順位 | 候補 | 費用（月、S1 のみ） | 品質の見込み | 手間 | 別会社か |
| --- | --- | --- | --- | --- | --- |
| 1 | Gemini CLI を検証役に使う（Gemini API キーで認証） | Gemini 4 Neon で 103〜165 ドル | Gemini 3.8 Flash が 80.00%（第三者計測）。Gemini 4 は表に未掲載で不明 | 小 | 別（Google） |
| 2 | Codex CLI を gpt-6.2-sol の API キー認証で使う | 69〜110 ドル | 現行で111回使用。ただし差分レビューの欠陥検出率は不明 | 小 | 別（OpenAI） |
| 3 | GitHub Copilot 固有 CLI を呼ぶ（非 Anthropic モデルを固定） | Pro 月10ドルから。追加クレジット込みの総額は不明 | 選択モデルとCLIの組み合わせの精度は不明 | 中 | モデル許可リストで別会社に限定 |

> [!IMPORTANT]
> OpenRouter 経由の Fireworks と OpenCode＋OpenRouter は、提供元の現行規約の確認が完了していないため推薦対象外とする。ZDR の設定だけで自動利用の許諾は確認できない。第5節の規約確認と設定検証を終えてから再採点する。

順位の理由は次のとおりである。

| 順位 | 理由 |
| --- | --- |
| 1 | 既存部品の登録まで済んでおり、手間が最小。有料の Gemini API はデータを製品改善に使わないと料金ページにある。第6節の通常単価の感度計算では Astra API より低額だが、キャッシュ込みの総額の順位は未確定 |
| 2 | 既存CLIを再利用でき、AstraのAPIより低単価。現行サブスクからの削減額は配分次第で、影の実行による精度確認が必要 |
| 3 | 公式がスクリプト・CIでの非対話実行を案内し、JSONLを解析できる。低い固定費で試せるが、月間クレジットの十分性は不明。学習利用のオプトアウトと送信先モデルの固定が前提 |

## 2. 前提と実測

直近 7 日の監督の実測を、料金の当てはめに使う。

| 項目 | 値 | 出所 |
| --- | --- | --- |
| Codex の実行回数と時間 | 約 520 回、約 87 時間 | 監督の実測（タスク 1706 の記述） |
| 内訳 | gpt-6-astra 291 回、gpt-6.1-sol 118 回、gpt-6.2-sol 111 回 | 同上 |
| 差分レビューの席（gpt-6-astra） | 258 回、入力 約 640 万トークン | 同上 |
| Claude Code の実行 | 874 回、約 107 時間 | 同上 |
| 出力トークン | 不明 | 1625 の記録は 2026-12-02 08:31 以降で、1 日に満たない |
| 差分レビュー以外の席のトークン | 不明 | 実測がない |

席の定義と月換算は次のとおりである。月は 30 日として換算した。

| 席 | 内容 | 週の実行 | 月の入力トークン | 区分 |
| --- | --- | --- | --- | --- |
| S1 | 差分レビュー（gpt-6-astra） | 258 回 | 約 2,743 万 | 実測の入力量。計算は 640 万 × 30 ÷ 7 |
| S2 | 上記以外の Codex 実行 | 262 回（520 − 258） | 約 2,785 万 | 外挿。S1 の 1 回あたり平均（約 2.5 万）を使う仮定で、実測ではない |
| S1 と S2 の合計 | Codex の全実行 | 520 回 | 約 5,528 万 | 外挿を含む |

> [!WARNING]
> 640 万がキャッシュ込みの入力かは未確認である。`rapitas-backend/services/agents/codex-cli-agent/codex-turn-usage.ts` は、記録時に入力からキャッシュ分を除いて別に数えている。監督の 640 万がどちらかは不明である。第6節では、この記録入力量の月換算を M として全て通常単価で計算した基準ケースと、キャッシュを含む場合・除く場合の補正を分ける。基準ケースを総支払額の上限・下限とは断定しない。出力は実測でなく、M の 5%、10%、20% と仮定する。キャッシュを除く定義なら、この比率は総入力に対する出力率ではない。

## 3. 比較表

各表の「出典」列は、その行の調べた日と URL である。上限の換算（実行回数、メッセージ数、リクエスト数）は、公式が換算を示さない限り直接比較しない。

### 3-1. サブスクリプション型

| 候補 | 料金 | 上限と時間窓 | CLI | 自動利用の規約 | rapitas の部品 | 別会社か | 出典 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| ChatGPT Plus | 月 20 ドル | 5 時間窓のローカルメッセージ数。GPT-6 Astra 5〜45、GPT-6.2 Astra 6〜50、GPT-6.2 Sol 17〜180、GPT-6.1 Sol 15〜160。週の上限が別にかかることがある（値は不明） | Codex CLI（ファイル読み取りとコマンド実行が可能） | 公式は、CI など非対話の自動処理には API キーを使うよう案内。Plus のログインでの自動実行の可否は文書に明記なし（不明） | 動く（`codex-cli-agent`） | 別（OpenAI） | 2026-12-02 https://developers.openai.com/codex/pricing.md |
| ChatGPT Pro 100 | 月 100 ドル | 5 時間窓の上限は現在なし。週や総量の値は不明。文書上、Pro 200 より総量が小さい | Codex CLI | Plus と同じ（不明） | 動く | 別（OpenAI） | 2026-12-02 https://help.openai.com/en/articles/9793128-about-chatgpt-pro-plans |
| ChatGPT Pro 200 | 月 200 ドル | 5 時間窓の上限は現在なし。週や総量の値は不明。Ultrafast は GPT-6.2 Sol の Codex のみ | Codex CLI | Plus と同じ（不明） | 動く | 別（OpenAI） | 2026-12-02 https://help.openai.com/en/articles/9793128-about-chatgpt-pro-plans |
| ChatGPT Pro 500 | 月 500 ドル | 5 時間窓の上限は現在なし。最も総量が大きい（値は不明）。Ultrafast を含む | Codex CLI | Plus と同じ（不明） | 動く | 別（OpenAI） | 2026-12-02 https://help.openai.com/en/articles/9793128-about-chatgpt-pro-plans |
| GitHub Copilot Pro | 月 10 ドル | 月 15 ドル分のクレジット。短期窓は不明 | Copilot固有CLI。ファイル・許可したコマンドを扱うProgrammatic modeあり | 公式がCI・自動実行を案内。個人版はGitHub規約J節（第5節） | 専用部品なし。Codexのプロセス実行が参考 | Anthropic のモデルも選べるため、許可リストで除く前提 | 2026-12-02 https://github.com/features/copilot/plans ; https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-programmatic-reference |
| GitHub Copilot Pro+ | 月 39 ドル | 月 70 ドル分のクレジット。短期窓は不明 | 同上 | 同上 | 同上 | 同上 | 2026-12-02 https://github.com/features/copilot/plans |
| GitHub Copilot Max | 月 100 ドル | 月 200 ドル分のクレジット。短期窓は不明 | 同上 | 同上 | 同上 | 同上 | 2026-12-02 https://github.com/features/copilot/plans |

> [!NOTE]
> 公式文書の数値は取得時点のものである。以前の検証では、GPT-6 Astra の値や Ultrafast の対象プランの記述が本書と違って見えたとの報告があった。本書は今回取得した原文のまま、GPT-6 Astra 5〜45、GPT-6.2 Astra 6〜50 と書いた。ChatGPT のプランページは更新が速いため、契約前に再確認が要る。
> Google AI Pro と Ultra のログインで Gemini CLI を使う経路は、2026-06-18 の提供終了により使えないため、表から外した（2026-12-08 https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/ ）。

### 3-2. 従量課金型の API

料金は 100 万トークンあたりのドルである。OpenAIの単価はStandardのShort context欄を使用し、長文脈・優先処理・キャッシュ書込等は含めない。リクエストごとの長さ分布とキャッシュ量が不明なため、第6節はこの条件での感度計算であり総支払額の上限・下限ではない。

| 候補 | 料金（入力 / 出力） | 上限と時間窓 | CLI | 自動利用の規約 | rapitas の部品 | 別会社か | 出典 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| OpenAI API gpt-6-astra | 10 / 50（キャッシュ入力 1） | 不明 | Codex CLI（API キー認証） | 公式が CI などの自動処理に API キー認証を案内 | 動く（`codex-cli-agent`） | 別（OpenAI） | 2026-12-02 https://developers.openai.com/api/docs/pricing.md |
| OpenAI API gpt-6.2-sol | 2 / 10（キャッシュ入力 0.10） | 不明 | Codex CLI | 同上 | 動く | 別（OpenAI） | 2026-12-02 https://developers.openai.com/api/docs/pricing.md |
| Gemini API Gemini 4 Neon | 3 / 15 | 不明 | Gemini CLI（API キー認証） | Gemini API の有料規約が適用（Gemini CLI の文書）。有料枠は入力を製品改善に使わない | 登録済み。認証と精度は未確認 | 別（Google） | 2026-12-02 https://ai.google.dev/gemini-api/docs/pricing.md.txt |
| Gemini API Gemini 4 Carbon | 4 / 20 | 不明 | Gemini CLI | 同上 | 同上 | 別（Google） | 2026-12-02 https://ai.google.dev/gemini-api/docs/pricing.md.txt |
| Gemini API Gemini 3.8 Flash | 0.75 / 3.75（2026-12-31 まで）、1.50 / 7.50（2027-01-01 から） | 不明 | Gemini CLI | 同上 | 同上 | 別（Google） | 2026-12-02 https://ai.google.dev/gemini-api/docs/pricing.md.txt |
| DeepSeek API deepseek-v4-pro | ピーク 1.32 / 3.96、オフピーク 0.66 / 1.98 | 同時実行 500 | 公式 CLI なし。Claude Code、Codex、OpenCode との連携ページあり | API 利用は連携先まで案内。ただしデータは中華人民共和国のサーバーに保存され訓練にも使われうる（プライバシーポリシー）。API への適用範囲は不明 | 近い部品は Codex CLI（OpenAI 形式とレスポンス API に対応） | 別（DeepSeek） | 2026-12-02 https://api-docs.deepseek.com/quick_start/pricing |
| DeepSeek API deepseek-flash | ピーク 0.30 / 1.20、オフピーク 0.15 / 0.60 | 同時実行 2,500 | 同上 | 同上 | 同上 | 別（DeepSeek） | 2026-12-02 https://api-docs.deepseek.com/quick_start/pricing |
| OpenRouter（集約） | モデルと提供元ごとに異なる（4-2 の表）。購入手数料は別 | 不明 | CLI なし（API のみ） | 規約§1・§3.2はAPI利用を扱う。§5.1はモデル・提供元規約への遵守を要求。個別経路の確認未完了で推薦対象外 | 向き先変更なら Codex CLI、API 直なら道具ループの新規実装 | モデルの提供元による。Anthropicを許可リストから除外 | 2026-12-02 https://openrouter.ai/terms ; https://openrouter.ai/docs/guides/features/zdr |
| Qwen API（qwen4-max） | OpenRouter 経由で 1.425 / 4.275。公式の直接料金は不明 | 不明 | 本行はAPI。公式 CLI は不明 | 不明（原文未取得） | OpenAI APIのスタブが参考。道具ループなし | 別（Alibaba） | 2026-12-02 https://openrouter.ai/api/v1/models |

### 3-3. 手元で動かすオープンモデル

| 候補 | 料金 | 上限 | CLI | 規約 | rapitas の部品 | 別会社か | 出典 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Qwen3.8-27B（重み公開、Apache-2.0） | 電気代のみ（実測なし、不明） | この PC の能力で決まる | OpenCode などの道具で呼ぶ | Apache-2.0（Hugging Face のモデル情報） | 近い部品なし | 別（Alibaba） | 2026-12-02 https://huggingface.co/api/models/Qwen/Qwen3.8-27B |
| 大型モデル（DeepSeek、GLM、Kimi、Mistral） | 該当せず（この PC では動かない。4-3） | 該当せず | 該当せず | モデルごとに MIT、other | 該当せず | 別 | 2026-12-02 https://huggingface.co/api/models/deepseek-ai/DeepSeek-V4-Pro-0813 |

## 4. オープンモデル

### 4-1. モデルと公開の評価

評価は Vals AI が公開する SWE-bench Verified の第三者計測（ハーネスは Mini-SWE-agent）である。取得した表の更新日は 2026-09-01 で、2026-12-02 の最新版すべてを比較する根拠にはならない。自己申告の値は今回取得していない。出典は https://www.vals.ai/benchmarks/swebench（2026-12-02 取得）である。重みの情報は Hugging Face のモデル API による。

| モデル | SWE-bench Verified（第三者計測） | 重みの公開、規模、ライセンス | モデルカードの出典 |
| --- | --- | --- | --- |
| DeepSeek V4 Pro 0813 | 96.40% | 公開、総パラメータ 約 1.65 兆、MIT | https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro-0813 |
| DeepSeek V4.1 Flash 1017 | 表に該当の版なし（V4 Flash 0731 が 88.80%）。この版の評価は不明 | 公開、約 7,632 億、MIT | https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017 |
| GLM 5.3 | 95.40% | 公開、約 7,533 億、ライセンスは other | https://huggingface.co/zai-org/GLM-5.3 |
| GLM 5.3 Flash | 92.00% | 公開、約 3,213 億、MIT | https://huggingface.co/zai-org/GLM-5.3-Flash |
| Kimi K3 / K3.1 Pro | K3 が 93.40%。K3.1 Pro の評価は表に未掲載で不明 | K3.1 Pro は公開、約 2.78 兆、ライセンスは other | https://huggingface.co/moonshotai/Kimi-K3.1-Pro |
| Qwen 3.8 27B | 86.00% | 公開、約 278 億、Apache-2.0 | https://huggingface.co/Qwen/Qwen3.8-27B |
| Qwen 3.8 Max | 85.60% | 重みの公開は不明（確認できず） | 未取得 |
| Mistral Large 4 | 不明（取得した表に行なし） | NVFP4 版が公開、約 1 兆（52B 活性）、ライセンスは other | https://huggingface.co/mistralai/Mistral-Large-4-1T-A52B-NVFP4 |
| Llama | 不明（取得した表に行なし） | meta-llama 配下で確認できた最新は 2025-04 の世代。現行の世代は確認できず | https://huggingface.co/meta-llama |

参考として、同じ表の上位は Claude Opus 5（97.00%）、DeepSeek V4 Pro 0813（96.40%）、GPT-5.6 Sol（96.20%）で、上位の差は 1 ポイントに収まる。この指標だけでは検証役の力を見分けにくい。

### 4-2. 3 通りの使い方の比較

単価は 100 万トークンあたりのドル（入力 / 出力）である。集約価格は2026-12-02に公開APIを再取得した。提供元名が一致しても直契約の価格とは限らない。最安は入力単価順で、出力率を含む総額の最安ではない。提供元APIの公式料金はDeepSeek以外は不明とし、集約先の表示価格から転記しない。

| モデル | (1) 提供元の API | (2) 集約 API の例（OpenRouter 経由の提供元価格） | (3) 手元 | 出典（日付とURL） |
| --- | --- | --- | --- | --- |
| DeepSeek V4 Pro | ピーク 1.32 / 3.96、オフピーク 0.66 / 1.98 | 別名 ~deepseek/deepseek-pro-latest は一覧で0.0999 / 4.40。エンドポイント応答は空のため実際の経路は不明 | 不可（4-3） | 2026-12-02 https://api-docs.deepseek.com/quick_start/pricing ; https://openrouter.ai/api/v1/models ; https://openrouter.ai/api/v1/models/~deepseek/deepseek-pro-latest/endpoints |
| DeepSeek V4.1 Flash | ピーク 0.30 / 1.20、オフピーク 0.15 / 0.60 | Sail Research 0.02 / 0.20。Fireworks flex・spot 0.15 / 0.60、通常0.30 / 1.20。Together通常0.30 / 1.20、Groq掲載なし | 不可 | 2026-12-02 https://api-docs.deepseek.com/quick_start/pricing ; https://openrouter.ai/api/v1/models/deepseek/deepseek-v4.1-flash-1017/endpoints |
| GLM 5.3 | 不明（直接料金は未取得） | Relace 0.0698 / 1.32。Fireworks flex・spot 0.70 / 2.20、通常1.40 / 4.40。Together通常1.40 / 4.40、Groq掲載なし | 不可 | 2026-12-02 https://openrouter.ai/api/v1/models/z-ai/glm-5.3/endpoints |
| Kimi K3.1 Pro | 不明（直接料金は未取得） | Relace 0.2403 / 8.1523。Fireworks通常2.00 / 10.00、Together通常2.00 / 10.00、Groq掲載なし | 不可 | 2026-12-02 https://openrouter.ai/api/v1/models/moonshotai/kimi-k3.1-pro/endpoints |
| Qwen 3.8 27B | 不明（直接料金は未取得） | Darkbloom 0.035 / 1.50。Fireworks、Together、Groq掲載なし。Cerebras 0.99 / 1.49 | 実用に不適（4-3） | 2026-12-02 https://openrouter.ai/api/v1/models/qwen/qwen3.8-27b/endpoints |
| Mistral Large 4 | 不明（直接料金は未取得） | Mistralのzdr経路0.70 / 2.10。Together、Groq、Fireworks掲載なし | 不可 | 2026-12-02 https://openrouter.ai/api/v1/models/mistralai/mistral-large-4-0/endpoints |
| Llama | 不明 | 最新世代を特定できず不明 | 不明 | 2026-12-02 https://openrouter.ai/api/v1/models ; 最新世代の個別URLは未取得 |

| 集約先 | 直接契約の料金・上限と時間窓 | 自動利用・保持・所在地 | 出典（日付とURL） |
| --- | --- | --- | --- |
| OpenRouter | モデル別の単価は本節。上限・時間窓は不明 | 個別経路の規約確認が必要。ZDR onlyと保持例外は第5節。所在地は経路ごとに不明 | 2026-12-02 https://openrouter.ai/terms ; https://openrouter.ai/docs/guides/features/zdr |
| Together | 不明（直接料金表は未取得） | 自動利用・学習・保持・所在地は不明 | 2026-12-02 未取得（本節の価格はOpenRouter経由のみ） |
| Groq | 不明（直接料金表は未取得） | 自動利用・学習・保持・所在地は不明。掲載なしはサービス不存在を意味しない | 2026-12-02 未取得 |
| Fireworks | 不明（直接料金表は未取得） | 現行規約PDF本文は未取得。取得できた旧規約には自動アクセス制限があり、現行適用は不明。推薦対象外 | 2026-12-02 https://fireworks.ai/terms-of-service |

3 通りの観点を横断して比べると次のとおりである。

| 観点 | (1) 提供元の API | (2) 集約 API | (3) 手元の PC |
| --- | --- | --- | --- |
| 費用 | 公式料金が取得できたのは DeepSeek のみ | 提供元の最安は桁違いに安い一方、安い提供元は量子化（fp4 など）や運営の実績が不明なものが多い | 電気代のみ。ただし 4 コア CPU を占有 |
| 上限 | DeepSeek は同時実行 500（Pro）、2,500（Flash） | 提供元ごと。不明 | PC の能力 |
| 手間 | 向き先を 1 つ設定 | キー 1 つで複数モデル。提供元の絞り込みが要る | 導入と調整が大きい |
| データ | 4-5。DeepSeek は不明点あり | ZDR onlyを明示選択。ただし保持例外あり（5-2） | 外部API・テレメトリーを無効化した推論のみなら外に出ない |
| 現実性 | 高い | 高い | 低い（4-3） |

### 4-3. 手元で動かす現実性

この PC の仕様は、2026-12-02 に `Get-CimInstance` で読み取った実測値である。

| 項目 | 値 |
| --- | --- |
| メモリ | 約 63.87 GiB（68,576,325,632 bytes） |
| GPU | Intel HD 630（報告値1 GiB）。独立したGPUは検出されず |
| CPU | Intel Core i7-7700、4 コア 4 スレッド |
| 既存の負荷 | 2026-12-01 の実測で PC 全体の平均 CPU が 59〜77% |

モデルごとの必要メモリは、重みだけの単純計算（総パラメータ × ビット幅 ÷ 8、10進GB）で示した。KV キャッシュと実行時の余裕は含まない。PCのRAMは約68.58 GBであり、GiBとは単位を区別する。公式の必要 GPU / VRAM は各モデルとも未取得で不明である。

| モデル | 総パラメータ | 4 ビット時の重み | 8 ビット時の重み | 判断（この PC） |
| --- | --- | --- | --- | --- |
| DeepSeek V4 Pro | 約 1.65 兆 | 約 825 GB | 約 1.65 TB | 不可。RAM約68.58 GBに入らない |
| DeepSeek V4.1 Flash | 約 7,632 億 | 約 380 GB | 約 760 GB | 不可 |
| GLM 5.3 | 約 7,533 億 | 約 377 GB | 約 750 GB | 不可 |
| GLM 5.3 Flash | 約 3,213 億 | 約 160 GB | 約 320 GB | 不可 |
| Kimi K3.1 Pro | 約 2.78 兆 | 約 1.39 TB | 約 2.78 TB | 不可 |
| Mistral Large 4 | 約 1 兆（名前の表記） | 約 500 GB | 約 1 TB | 不可 |
| Qwen 3.8 27B | 約 278 億 | 約 14 GB | 約 28 GB | 重みは入る。専用 GPU がなく、生成速度は未測定で不明。実用に不適 |
| Llama | 不明 | 不明 | 不明 | 判断不能 |

結論として、手元実行は採らない。Qwen 3.8 27B の CPU 上の速度を実測すれば確定できるが、CPU を常時使わない方針と、検証が長い作業であることから、実測の優先度は低い。

### 4-4. 長い作業の道具

| 道具 | 非対話の呼び出し | 出力の形式 | rapitas から呼べるか | 出典 |
| --- | --- | --- | --- | --- |
| OpenCode | `opencode run "<指示>"` で非対話に実行できる | `--format json` でJSONL（改行区切りJSON） | 呼べる見込み。JSONLイベントの終了・失敗判定、停止伝播の実機確認が必要 | 2026-12-02 https://opencode.ai/docs/cli/commands/ |
| Aider | `--message` と `--yes` で 1 回の指示を実行して終了する | テキスト。編集の自動コミットが既定 | 呼べる。検証役は編集しない用途のため、読み取り専用の使い方の確認が要る | 2026-12-02 https://aider.chat/docs/scripting.html |
| OpenHands | `openhands --headless -t "<課題>"` で非対話に実行できる | JSON 出力のモードあり | 呼べる見込み。ただし CLI は保守が止まっており、文書は将来削除予定と明記 | 2026-12-02 https://docs.all-hands.dev/usage/how-to/headless-mode |

これらの道具はファイルとコマンドの権限を持つ。検証役として使うときは、サンドボックスの範囲、権限、プロンプトインジェクション、任意コマンド実行の経路を設計する必要がある。検証対象のコードに書かれた指示で、道具が意図しない操作をするリスクがある。

### 4-5. 規約とデータの扱い

| 提供元 | 学習への利用 | 保持 | 所在地 | 出典 |
| --- | --- | --- | --- | --- |
| DeepSeek（API とアプリ） | プライバシーポリシーは、機械学習モデルの訓練と改善のために情報を使うと記載。API 入力への適用は不明 | 不要になった個人情報の削除は記載。API の保持期間は不明 | 収集した情報を中華人民共和国の安全なサーバーに保存と記載。開放プラットフォーム規約の準拠法は中国本土の法 | 2026-12-02 https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html |
| Gemini API（有料枠） | 製品改善に使わない（料金ページ）。無料枠は使う | 不明 | 不明 | 2026-12-02 https://ai.google.dev/gemini-api/docs/pricing.md.txt |
| OpenAI API | 既定では学習に使わない | 不正利用監視ログは原則最大30日（法令・安全上の延長あり）。Responsesの状態は既定で少なくとも30日。ZDRは承認条件・機能別例外あり | 契約・リージョン設定次第。本アカウントは不明 | 2026-12-02 https://developers.openai.com/api/docs/guides/your-data |
| GitHub Copilot個人版 | 規約J.3で学習利用を許諾。設定でオプトアウト可能 | 固定保持期間・ZDRは不明 | 不明 | 2026-12-02 https://docs.github.com/en/site-policy/github-terms/github-terms-of-service#j-ai-features-training-and-your-data |
| OpenRouter | ZDRとSafety Retentionでは学習しない | ZDRにも例外あり。Safety Retentionは未検出の入力も安全目的で保存可能。第5節参照 | 提供元ごと。不明 | 2026-12-02 https://openrouter.ai/docs/guides/features/zdr |
| Qwen、GLM、Kimi、Mistral、Llama の提供元直結 | 不明（今回は方針を取得していない） | 不明 | 不明 | 未取得 |
| 手元実行 | 外部送信なし | ローカル | ローカル | 該当せず |

## 5. 規約・データ・認証

### 5-1. 自動利用の可否

| 経路 | 判断 | 根拠 |
| --- | --- | --- |
| OpenAI API キー（Codex CLI） | 確認できた | 公式が CI などのプログラム的な Codex 利用に API キー認証を案内（https://developers.openai.com/codex/auth.md、2026-12-02） |
| ChatGPT Plus、Pro のログイン | 確認できない（不明） | 文書は非対話の自動化に API キーか、Enterprise のアクセストークンを案内する。Plus と Pro のログインでの自動実行は明記なし |
| Gemini API キー（Gemini CLI） | 公式が自動実行を案内。API規約の遵守が前提 | APIキー利用時はGemini API規約が適用。開発者の業務利用を扱い、競合モデル開発・制限回避等は禁止。2026-12-02 https://geminicli.com/docs/resources/tos-privacy/ ; https://geminicli.com/docs/cli/headless/ ; https://ai.google.dev/gemini-api/terms |
| Google AI Pro、Ultra のログインで Gemini CLI | 使えない | 2026-06-18 に提供終了。2026-12-08 https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/ |
| GitHub Copilot固有CLI | 公式が自動実行を案内。利用規約の遵守が前提 | 個人版の適用規約はGitHub規約J節。プログラムモードをCI・自動ワークフローで使う公式手順あり。2026-12-02 https://docs.github.com/en/copilot/how-tos/copilot-cli/automate-copilot-cli/run-cli-programmatically ; https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features#github-copilot |
| OpenRouter共通 | API利用の根拠は確認。経路一律の許諾は判断しない | §1はAPIアクセス、§3.2はAPI認証情報、§5.1は各モデルの適用規約の事前確認と遵守を要求。2026-12-02 https://openrouter.ai/terms |
| OpenRouter → Fireworks → GLM / DeepSeek | 規約未確認のため対象外 | モデルライセンスだけでは提供元規約の確認を代替できない。現行PDFは取得を試みたが本文未確認。旧Web規約の自動アクセス制限の適用範囲も不明。2026-12-02 https://fireworks.ai/terms-of-service |

規約の確認単位は、呼出し道具、集約サービス、実際の推論提供元、モデルで分ける。OpenCodeのJSONL対応やMITライセンスだけを、接続先APIの自動利用許可の根拠にしない。

| 対象 | 確認結果と制約 | 出典（日付とURL） |
| --- | --- | --- |
| GLM 5.3モデル | 使用・実行・商用利用を許す独自ライセンス。一定規模のModel as a Service事業者には追加審査条件あり。Fireworksのサービス規約は別途必要 | 2026-12-02 https://huggingface.co/zai-org/GLM-5.3/raw/main/LICENSE |
| DeepSeek V4.1 Flashモデル | MIT。表示義務あり。公式APIや集約先のデータ保持・サービス規約を免除しない | 2026-12-02 https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017/raw/main/LICENSE |
| OpenAI API | API向けServices Agreementが適用。Codexの公式認証文書は自動利用にAPIキーを案内 | 2026-12-02 https://openai.com/policies/services-agreement/ ; https://developers.openai.com/codex/auth.md |

### 5-2. ゼロデータ保持の強制

| 条件 | 導入前に確認する内容 |
| --- | --- |
| ZDR onlyの明示選択 | アカウントまたはguardrailでZDRを有効化し、GoogleとAll other modelsの両区分でZDR onlyを選ぶ。未選択のself-serveはSafety Retentionを許す |
| リクエストの指定 | `provider.zdr: true` はアカウント・guardrailの選択を継承する。フラグだけでSafety Retentionは除外されない |
| 保持例外 | ZDRは通常の入力・応答保存をしない意味。CSAM疑いの審査・通報・法的保存、利用者が明示的に保存を選んだ場合は例外。メモリ内キャッシュは保持に数えない |
| 適用範囲 | 推論のルーティングに適用。検索・ツール・プラグインは別の保持方針。学習拒否と不保持も別の設定 |

出典: [OpenRouter ZDR](https://openrouter.ai/docs/guides/features/zdr)（2026-12-02）。ZDR候補一覧にもSafety Retention経路が含まれるため、一覧への掲載だけで不保持を保証しない。

導入タスクではモデルと提供元を許可リストに固定し、規約確認済み経路以外へのフォールバックを無効にする。許可経路が使えなければ送信を中止し、制約を緩めない。Codex CLIとOpenCodeからの設定伝播、実際の配送先、ログ保存の無効化は未検証であり、実コード送信前の必須確認とする。[ルーティング設定](https://openrouter.ai/docs/guides/routing/provider-selection)（2026-12-02）。

### 5-3. 認証情報

認証情報は、AGENTS.md の方針どおり OS keychain に置き、DB や平文ファイルに保存しない。API キーを環境変数で子プロセスへ渡す場合も、ログに出さない。

### 5-4. 外部枠組みの権限

OpenCode、Aider、OpenHands はファイルとコマンドの権限を持つ。サンドボックスの範囲、書き込みを許す場所、ネットワーク、プロンプトインジェクション、任意コマンド実行の経路を、導入前に設計する。

### 5-5. 中国系 API へのコード送信

DeepSeek の公式のプライバシーポリシーには、訓練への利用と中華人民共和国のサーバーへの保存が書かれている。API 入力にそのまま当たるかは原文から判断できない。社内コードを送る可否が決まるまでは推薦に含めない。海外提供元で同じ重みを動かす場合も、所在地・再委託先・保持を個別に確認する。ZDRはデータ所在地の保証ではない。

推薦先も送信許可を意味しない。Copilot個人版では学習利用をオプトアウトし、保持期間・所在地が不明な間は機密コードを送らない。OpenAIとGeminiの有料APIも、契約条件・保持・所在地を確認して承認されたデータだけを影の実行へ送る。アカウントや資格情報の共有、上限の回避、第三者へのアクセス再販を前提にしない。

## 6. 組み合わせ別の月額見込み

為替は使わず、ドルのまま書く。ChatGPT の現行契約は月約 3 万円と聞いているが、どの Pro プランかは未確認である。

基準ケースの計算式は M × p + M × r × q である。M は第2節の記録入力量の月換算（百万トークン）、p は通常入力単価、q は出力単価、r は M に対する仮定の出力率（5%、10%、20%）である。結果はこの出力率順、月あたりのドルで書く。第6-2節と第6-3節の API 金額は全てこの条件の感度計算であり、請求総額の予測区間や最低料金ではない。

### 6-0. 入力の定義とキャッシュの補正

| 640 万の定義 | 入出力料金の式 | 基準ケースとの関係 |
| --- | --- | --- |
| キャッシュ込み | (M − C) × p + C × pc + M × r × q | C は M の内数（0 ≤ C ≤ M）、pc はキャッシュ入力単価。pc < p なら基準ケースより低くなる |
| キャッシュ除外 | M × p + C × pc + M × r × q | C は別計上（C ≥ 0）。基準ケースに C × pc が加わる |
| 定義または C が不明 | 不明 | 両式のどちらかを決められず、基準ケースを総額の上限・下限にできない |

両式とも出力を M × r に固定した反例用の仮定で、実測の出力量ではない。キャッシュ率は移行先でも同じになるとは限らない。キャッシュ書込・長文脈・優先処理・手数料・税等は別で、総支払額を確定するにはそれらと S2 の実測も必要である。

### 6-0a. 反例・境界の計算テスト表

gpt-6-astra の通常入力 p=10、キャッシュ入力 pc=1、出力 q=50 を使う。2026-12-02 13:20 JST に [公式料金の Standard / Short context](https://developers.openai.com/api/docs/pricing.md) を再取得し、表の原値 10.00 / 1.00 / 50.00 を確認した。単価は百万トークンあたりドル。以下は仮定を変えた計算テストであり、観測されたキャッシュ率ではない。

| ケース | 入力の定義・仮定 | 期待額（出力率 5%、10%、20%） | 確認する反例・境界 |
| --- | --- | --- | --- |
| T1 | S1、込み、C=0 | 342.86、411.43、548.57 ドル | 基準ケースと一致。丸めた343ドルはこの条件の値 |
| T2 | S1、込み、C=0.5M | 219.43、288.00、425.14 ドル | 通常単価の基準ケースより低額 |
| T3 | S1、込み、C=0.9M | 120.69、189.26、326.40 ドル | S1が200ドル未満でも S2 は別途必要 |
| T4 | S1、込み、C=M | 96.00、164.57、301.71 ドル | 全入力がキャッシュという数学上の境界。実現性は未確認 |
| T5 | S1、除外、C=M | 370.29、438.86、576.00 ドル | 別計上のキャッシュ料金27.43ドルを加える |
| T6 | S1、除外、C=不明 | 不明 | キャッシュを0扱いして総額を確定しない |
| T7 | S1+S2、込み、C=M | 193.49、331.69、608.11 ドル | 全席Astra・出力5%では200ドルを下回る仮定もある。削減の実証ではない |
| T8 | M=0、込み、C=0 | 0.00、0.00、0.00 ドル | 出力も0という境界。未記録を0に置換する意味ではない |

T1〜T6 は M=6.4 × 30 ÷ 7、T7 は M=(6.4 × 30 ÷ 7) × 520 ÷ 258 を使い、丸めは最後だけ小数第2位まで行う。T7 の S2 は Astra に寄せた反例用の外挿で、現行の混合モデル運用の再現ではない。200ドルは比較用の Pro 200 であり、現行契約が Pro 200 だとは確認できていない。

### 6-1. 席の配分

| 案 | S1 差分レビュー（月 約 2,743 万入力） | S2 その他（月 約 2,785 万入力、外挿） |
| --- | --- | --- |
| 現状 | ChatGPT Pro | ChatGPT Pro |
| B | DeepSeek V4 Pro の API（Codex CLI の向き先変更） | ChatGPT Plus |
| C | OpenRouter経由のDeepSeek V4.1 Flash（Fireworks通常経路） | 同じ経路 |
| C0（比較用） | DeepSeek V4 Pro の直接API | DeepSeek V4 Pro の直接API |
| D | Gemini 4 Neon の API（Gemini CLI） | Gemini 4 Neon の API |
| E | gpt-6.2-sol の API（Codex CLI） | gpt-6.2-sol の API |
| F | ChatGPT Pro 100 | ChatGPT Pro 100 |

ピーク時間の想定は次のとおりである。DeepSeek のピークは UTC の 01:00〜04:00 と 06:00〜10:00（月〜金、中国の祝日を除く）で、これは日本時間の 10:00〜13:00 と 15:00〜19:00 に当たる。検証ゲートが日本の昼間に集中するなら、ピーク単価に近づく。配分は不明なため、オフピークとピークの両端を区間として書いた。

### 6-2. 従量の計算結果

全行とも第6節の基準ケース（記録入力量 M を全て通常単価で計算）である。キャッシュ補正と実際の総額の不確実性は第6-0節を適用する。

| 対象 | S1 のみ（月 約 2,743 万入力） | S1 + S2（月 約 5,528 万入力） |
| --- | --- | --- |
| gpt-6-astra（10 / 50） | 343、411、549 | 691、829、1,106 |
| gpt-6.2-sol（2 / 10） | 69、82、110 | 138、166、221 |
| deepseek-v4-pro オフピーク（0.66 / 1.98） | 21、24、29 | 42、47、58 |
| deepseek-v4-pro ピーク（1.32 / 3.96） | 42、47、58 | 84、95、117 |
| gemini-4-neon（3 / 15） | 103、123、165 | 207、249、332 |
| gemini-4-carbon（4 / 20） | 137、165、219 | 276、332、442 |
| OpenRouter / Fireworks通常 / DeepSeek V4.1 Flash（0.30 / 1.20） | 10、12、15 | 20、23、30 |

### 6-3. 案ごとの月額

従量を含む案 B・C・C0・D・E の区間は、基準ケースの出力率と時間帯を変えた範囲である。実際の請求額の下限・上限ではなく、キャッシュを含む総額は不明である。

| 案 | 月額の見込み | 計算 | 上限に収まるか |
| --- | --- | --- | --- |
| 現状 | 約 3 万円（契約の値、プランは未確認） | 契約の値 | 5 時間窓の上限なし。週の上限は不明 |
| B | 41〜78 ドル（オフピーク 21〜29 + 20、ピーク 42〜58 + 20） | Plus 20 ドル + 6-2 の S1 の値 | Plus 側は換算不明。DeepSeek 側は同時実行 500 の上限があるが、rapitas の同時検証数に対する十分性は未確認 |
| C | 約20、23、30ドル（出力5%、10%、20%）。購入手数料・税は別 | (27.428571 + 27.853821) × (0.30 + 出力率 × 1.20) | 上限と時間窓は不明。規約未確認のため費用比較のみ、推薦対象外 |
| C0 | 42〜117 ドル | 6-2 の S1 + S2 のオフピークからピークの範囲 | 同時実行500に対する十分性は未確認。データの扱い（5-5）も未解決 |
| D | 207〜332 ドル | 6-2 の gemini-4-neon の S1 + S2 | 不明 |
| E | 138〜221 ドル | 6-2 の gpt-6.2-sol の S1 + S2 | 不明 |
| F | 100 ドル | 契約の値 | 5 時間窓の上限なし。ただし文書上 Pro 200 より総量が小さく、収まるかは不明 |

読み方は次のとおりである。

- gpt-6-astra の S1 は基準ケースで約343、411、549ドルとなるが、最低料金ではない。第6-0a節の T3・T4 では S1 の金額が下がり、T5 では別計上のキャッシュ料金が加わる。同一モデルの API 化で安くなるかは、入力の定義・キャッシュ量・出力量・全席の配分・現行契約を確定するまで不明である。
- モデル変更やサブスクの枠に収める案に加え、同一モデルの API 化も比較対象に残す。T7 は一定の仮定では全席の計算額が200ドルを下回る反例だが、実際にそのキャッシュ率を達成できる証拠ではない。モデルを変えた場合の判定精度も、本書では評価できない。
- 案 B と C0 の直接API、案 C の集約経路は、第5節の規約・データ条件が未解決のため推薦に含めない。
- 案 A（S1 を Google AI Pro のログインの Gemini CLI にする案）は、2026-06-18 の提供終了により取り下げた（https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/ ）。
- OpenRouterの低価格例はflex・spot限定。GLM 5.3（0.70 / 2.20）のS1は約22〜31ドル、DeepSeek V4.1 Flash（0.15 / 0.60）のS1は約5〜7ドル。案Cは通常経路を使い、同じ単価・配分ならS1の約10〜15ドルとS2の約10〜15ドルの合計が約20〜30ドルになる。いずれも基準ケースで、キャッシュは第6-0節の補正が必要。購入手数料・税も含まず、総支払額は未確定。
- 基準ケースのオフピーク・出力率5%では、案Bは20 + 27.428571 × (0.66 + 0.05 × 1.98) = 約40.82ドル、C0は55.282392 × (0.66 + 0.05 × 1.98) = 約41.96ドルとなる。実料金の最小値ではない。サブスク配分が違うので一致しないが、BのS2を同じAPIに置き換えるとC0と一致する。キャッシュ補正後も各席の定義・量・単価をそろえて比較する。

## 7. 組み込みの手間と推薦

### 7-1. 現行コードの対応状況

| 項目 | 現行コードの事実 | 出典 |
| --- | --- | --- |
| エージェントの種別 | `AgentType` に `claude-code`、`codex`、`gemini`、`anthropic-api`、`openai-api`、`ollama` がある | `rapitas-backend/services/agents/capabilities/agent-capabilities.ts` |
| 生成できる種別 | 生成経路があるのは `claude-code`、`codex`、`gemini`、`custom`。`gemini` は Gemini CLI のエージェントを作る | `rapitas-backend/services/agents/agent-factory.ts` |
| Gemini の能力 | 検証役（`verifier`、`auto_verifier`）を得意な役割に持つ。厳密な指示に従う、読み取り専用の枠をサポート | `rapitas-backend/services/agents/capabilities/agent-capabilities.ts` |
| DB とスキーマ | `agentType` は文字列で受け付ける。型の追加でスキーマ変更は要らない | `rapitas-backend/routes/agents/crud/agent-crud-router.ts` |
| Anthropic API の部品 | 道具の呼び出しの記述がなく、1 回の応答を返す実装 | `rapitas-backend/services/agents/providers/anthropic-api-provider/agent.ts` |
| OpenAI API の部品 | スタブ。ファイル読み取り、書き込み、端末、コード実行の能力がすべて false。`openai` パッケージは未導入 | `rapitas-backend/services/agents/providers/openai-provider.ts` |
| Gemini API の部品 | 道具なし | `rapitas-backend/services/agents/providers/gemini-provider.ts` |

### 7-2. 候補ごとの使える形と手間

| 候補 | 使える形 | 近い既存の部品 | 手間 | 理由 |
| --- | --- | --- | --- | --- |
| Codex CLI（Plus、Pro、API キー） | CLI（読み取りとコマンド実行が可能） | `rapitas-backend/services/agents/codex-cli-agent/process-runner.ts` | 小（動作中） | 追加の作業はプランや API キーの切り替えのみ |
| Gemini CLI（有料の API キーのみ） | CLI | `rapitas-backend/services/agents/providers/gemini-cli-agent.ts` | 小 | 登録と生成経路は既にある。残るのは (a) 認証の設定（有料の API キー。個人アカウントのログインは 2026-06-18 に終了）、(b) 検証役としての役割設定、(c) 精度の影響実測。実機での認証と精度は未確認 |
| Codex CLI の向き先変更（OpenRouter、DeepSeek） | CLI | `rapitas-backend/services/agents/codex-cli-agent/process-runner.ts` | 中 | モデル・URL・認証の指定に加え、Responses互換性、道具呼出し、配送先の固定、ZDR条件、停止・出力解析の確認が必要。現行の引数生成は推論設定中心であり、そのまま使えるとは判定しない |
| OpenRouter を API で直接呼ぶ | API のみ | `rapitas-backend/services/agents/providers/openai-provider.ts`（スタブ） | 大 | 道具ループ（ファイル読み取り、テスト実行）を新規に書く必要がある。Anthropic の API の部品にも道具ループはなく、流用できない。新しい種別を足すなら、`agent-factory.ts` の `AGENT_TYPES` と生成の分岐、`agent-capabilities.ts` などの波及確認が要る（件数は今回再確認していない） |
| Gemini API を API で直接呼ぶ | API のみ | `rapitas-backend/services/agents/providers/gemini-provider.ts`（道具なし） | 大 | 同上。Gemini CLI がある以上、直接呼ぶ利点は小さい |
| Qwen API（Alibaba直結 / OpenRouter経由） | APIのみ。外部CLI併用は別経路 | `rapitas-backend/services/agents/providers/openai-provider.ts`（スタブ） | 大 | エンドポイントと認証の設定、API互換性の確認、ファイル読取・テスト実行の道具ループ、上限・再試行・停止処理が必要。直接料金と適用規約が不明で推薦対象外 |
| DeepSeek、GLM、Kimi、Mistral、LlamaのAPI直結、およびTogether / Groq / Fireworks直結 | API。道具は外部CLIかrapitasが担当 | `rapitas-backend/services/agents/providers/openai-provider.ts`（スタブ） | 大 | APIごとの互換性・道具ループ・課金と停止の実装が必要。Codex互換経路が確認できた場合のみ別行の中評価。未確認のモデル・提供元規約を承認済みと扱わない |
| OpenCode、Aider、OpenHands | CLI（外部の枠組み） | `rapitas-backend/services/agents/codex-cli-agent/process-runner.ts` | 中〜大 | OpenCodeはJSONL対応。イベントをrapitasの完了・エラーに変換し、停止伝播、サンドボックス、権限を設計する。Aiderはテキスト解析、OpenHandsは保守状況の確認が必要 |
| GitHub Copilot固有CLI（Pro / Pro+ / Max） | `copilot -p` で非対話。`--output-format json` はJSONL。ファイル読取・許可コマンド実行あり | `rapitas-backend/services/agents/codex-cli-agent/process-runner.ts` | 中 | 独立したprovider / runner、認証、JSONLイベント変換、終了コード・停止伝播、道具権限、非Anthropicモデル固定が必要。実機は未確認。2026-12-02 https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-programmatic-reference |
| GitHub Copilotの第三者エージェント機能 | Codex / Claude Codeを呼ぶ別経路 | Codex経路は参考になるがCopilot接続なし | 大 | Copilot固有CLIと別に認証・イベント連携・利用枠を確認。Claude Codeは別会社条件を満たさず対象外 |
| 手元のオープンモデル | CLI または API | なし | 大 | 4-3 のとおり、この PC では実用にならない |

### 7-3. 推薦の採点

4軸を3段階（高=3、中=2、低=1）で採点する。不明は採点保留とし、公開ベンチと実際の欠陥検出率を同一視しない。総点で品質を保証せず、まず自動利用の根拠と別会社条件で選別し、既存部品での試行容易性を優先する。Fireworks経由は規約未確認のため対象外とした。費用の採点は公表単価と第6節の基準ケースの参考評価であり、キャッシュ込みの請求総額の順位や現行契約からの節約を保証しない。

| 候補 | 費用 | 品質の見込み | 手間 | 別会社か | 規約 | 判定 |
| --- | --- | --- | --- | --- | --- | --- |
| Gemini CLI（有料APIキー） | 中(2) | 中(2、旧世代の公開評価。Neonの精度は不明) | 高(3) | 高(3、Google) | 第5節の公式非対話利用とAPI規約を確認 | 1 位。既存部品で別会社の選択肢を増やす |
| Codex CLI（gpt-6.2-solのAPIキー） | 中(2) | 不明（現行111回の実行は精度の証拠ではない） | 高(3) | 高(3、OpenAI) | 第5節のAPI自動利用を確認 | 2 位。追加部品が少なく単価を下げられる |
| GitHub Copilot固有CLI | 不明（固定費は低いが超過量不明） | 不明（モデルと道具の組み合わせで測定） | 中(2) | 高(3、非Anthropic固定が前提) | 第5節の公式自動実行と個人版規約を確認 | 3 位。JSONL対応の独立したCLI経路 |
| Codex CLIのOpenRouter接続 / OpenCode＋OpenRouter | 高(3、参考単価) | 不明（対象版とハーネスで再測定） | 中〜低 | 設定次第 | Fireworks経由の現行規約が未確認 | 規約未確認のため対象外 |
| Codex CLI の向き先変更（DeepSeek 直結） | 高 | 高 | 中 | 高 | データの扱いが未確定 | 対象外 |
| Gemini CLI（Google AI Pro のログイン） | 該当せず | 該当せず | 該当せず | 該当せず | 2026-06-18 に提供終了（https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/ ） | 対象外（使えない） |
| ChatGPT のログインでの自動実行 | 中 | 高 | 高 | 高 | 自動利用が不明 | 対象外（現行運用は継続） |
| Qwen API | 不明 | 不明 | 低 | 高 | 不明 | 規約未確認のため対象外 |
| OpenRouter を API で直接呼ぶ | 高 | 不明 | 低 | 設定次第 | 個別モデル・提供元の確認未完了 | 規約未確認のため対象外 |
| 手元のオープンモデル | 不明 | 中 | 低 | 高 | 該当せず | 圏外 |

## 8. 未確認と次の一手

| 未確認の項目 | 理由 | 次の一手 |
| --- | --- | --- |
| Plus と Pro の週の上限 | 文書に値がない（利用状況の画面で確認とだけ記載） | 契約中のアカウントの利用状況で確認 |
| サブスクのログインでの自動実行の可否 | Plus、Proは不明。Copilot固有CLIは公式の自動実行案内を確認済み | 未確認経路は推薦対象外。アカウント共有や上限回避を前提にしない |
| DeepSeek API の入力データの扱い | プライバシーポリシーが API 入力に当たるか判断できない | 運用者の判断、または提供元への確認 |
| 推薦先の契約別データ条件 | OpenAIの保持方針とCopilotの学習オプトアウトは確認済み。各契約の所在地・実設定、Geminiの保持期間は不明 | 送信許可を確認し、未確認の間は機密コードを送らない |
| Together、Groq、Fireworks の直接料金と適用規約 | 直接価格は不明。Fireworksは旧規約と現行PDFを照合できず、OpenRouter経由も許諾未確認 | 現行規約を取得して個別経路を確認。解決までは推薦対象外 |
| Qwen の公式 API の料金と規約 | 取得していない | 原文の確認 |
| Gemini 4、Kimi K3.1 Pro、DeepSeek V4.1 Flash の公開評価 | 取得した表に行がない | 最新の評価を再取得 |
| Llama と Mistral の SWE-bench | 取得した表に行がない | 別の公開結果を調べる |
| OpenCodeとCopilotのJSONL連携 | 公式文書で形式は確認済み。rapitasの解析・停止伝播は未実装 | 別タスクで正常終了・中断・失敗イベントを実機確認 |
| OpenRouterのZDR only設定伝播 | 設定方法・保持例外は確認済み。利用者アカウント・CLI経路は未検証 | 第5節の条件を設定し、配送先と不許可時の送信中止を実証 |
| Qwen 3.8 27B の CPU での速度 | 実測していない | 必要なら 1 回だけ実測 |
| 席ごとの出力トークンとキャッシュ量 | 記録期間が短く、監督の640万がキャッシュ込みか除外か不明 | 集計元の定義を照合し、通常入力・キャッシュ入力・出力を席別に記録。移行先のキャッシュ実績と追加料金、現行契約を確認し、第6-0節の式で総額を再計算 |
| Antigravity CLI の実機での認証と検証精度 | `agy` と API キーが無く、実機で動かしていない | `agy` と有料の Gemini API キーを用意し、1707 の影の実行の候補に `agy:<model>` を指定して測る |

置き換えの可否は、1707 の影の実行で決める。次の 4 条件をすべて満たすときだけ置き換える。本書の見積もりは料金の調査であり、精度の根拠にはならない。

| 条件 | 基準 |
| --- | --- |
| 件数 | 最小 50 件 |
| 判定の一致率 | 98% 以上 |
| 差し戻し率 | 今以下 |
| 見逃した欠陥の数 | 今以下。欠陥単位で数える。分母は今の検証役が捕まえた欠陥なので、今の見逃しは定義上 0 件であり、候補も見逃し 0 件が必要 |

見逃した欠陥の数を加える理由は、欠陥が稀なとき、前の 3 条件だけでは何も差し戻さない候補も通ってしまうためである。

数え方は次のとおりである。

1. 数える単位は欠陥 1 件とする。案件番号と欠陥の連番で識別する。
2. 正解の欠陥は、今の検証役が指摘し、再現か修正で本物と確認できた欠陥とする。
3. 捕捉は、候補の指摘が同じ原因（場所と、何が壊れるか）を具体的に示した場合だけとする。表現の違いは問わない。案件を差し戻しただけでは捕捉に数えない。
4. 1 つの指摘は、各欠陥を個別に示すときだけ、複数の欠陥の捕捉とする。
5. 捕捉していない欠陥は見逃しとする。対応が判断できない欠陥も見逃しとする。候補の実行が失敗した、または出力がない案件は、その案件の欠陥すべてを見逃しとする。
6. 指摘との対応づけは、候補モデルではなく監督か人が行う。欠陥ごとに候補の指摘の引用を記録する。
7. 候補だけが見つけた欠陥は別に記録する。見逃しとは相殺しない。
8. 欠陥の件数が 0 のときは未確認とし、置き換えない。影の実行を続ける。欠陥件数の最小値は、本書では定めない。

| 例 | 50 件中、正常 49 件、欠陥 1 件。候補はすべて通す |
| --- | --- |
| 判定の一致率 | 98%（条件を満たす） |
| 差し戻し率 | 0%（条件を満たす） |
| 見逃した欠陥 | 候補 1 件、今の検証役 0 件（条件を満たさない） |
| 結果 | 置き換えない |

案件の合否が今の検証役と一致しても、欠陥を見逃せば置き換えない。次の 2 例は、どちらも件数、一致率、差し戻し率の条件を満たす。

| 反例 | 一致率と差し戻し率 | 見逃し | 結果 |
| --- | --- | --- | --- |
| 50 件中、欠陥 1 件。候補は同じ案件を誤った理由で差し戻し、正常 49 件は通す | 100%、今と同じ | 1 件 | 置き換えない |
| 50 件中、欠陥のある案件は 1 件で欠陥 2 件。候補は 1 件だけを指摘し、正常 49 件は通す | 100%、今と同じ | 1 件 | 置き換えない |

### 使用知識

提示されたK番号付きの知見を今回の文書修正の判断には使用していない。承認済み計画と検証指摘V1〜V4、公式資料、現行コードを根拠とした。
