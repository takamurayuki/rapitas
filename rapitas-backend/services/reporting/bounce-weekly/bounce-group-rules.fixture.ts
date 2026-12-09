/**
 * bounce-group-rules.fixture
 *
 * The example transitions of task 1819's verify.md (section 4), copied from
 * GET /workflow/tasks/:id/transitions with long text cut. No example is invented.
 */
import type { BounceGroup } from './bounce-group-rules';

export interface GroupExample {
  id: number;
  taskId: number;
  cause: string;
  group: BounceGroup;
  meta: Record<string, string>;
}

/** One example row. */
function row(
  id: number,
  taskId: number,
  cause: string,
  group: BounceGroup,
  meta: Record<string, string>,
): GroupExample {
  return { id, taskId, cause, group, meta };
}

/** The tests-not-run rows differ only by id and job id, so they share one builder. */
function testsNotRun(id: number, taskId: number, job: string, group: BounceGroup): GroupExample {
  const detail = 'job ' + job + ' has no passing, attributed test run (ran=false)';
  const reason = 'verify-claim tests-not-run: ' + detail + ' «' + detail + '»';
  return { id, taskId, cause: 'verify_repair', group, meta: { reason } };
}

export const GROUP_EXAMPLES: readonly GroupExample[] = [
  row(31181, 1813, 'plan_revision_requested', 'handover', {
    instruction:
      '質問「計画をどうするか」への回答により計画改訂が要求されました。選択: 決定どおりに計画を直す（計画の作成に戻り、決定に従って直す）。回答本文: PD1: revise。理由: 決定どおり、ci-gate-tests.txt の整理（空行とコメントを詰め',
    routingReason: 'approach_change',
  }),
  row(30032, 1576, 'plan_revision_requested', 'handover', {
    instruction:
      '質問「計画をどうするか」への回答により計画改訂が要求されました。選択: 決定どおりに計画を直す（計画の作成に戻り、決定に従って直す）。回答本文: PD1: revise。理由: 監督(代理回答): revise。決定 D6 の「自分の記録を消す」は維持す',
    routingReason: 'approach_change',
  }),
  row(24399, 1606, 'plan_revision_requested', 'handover', {
    instruction:
      '質問「計画をどうするか」への回答により計画改訂が要求されました。選択: 決定どおりに計画を直す（計画の作成に戻り、決定に従って直す）。回答本文: PD1: revise。理由: 決定 D1 のとおり、影の回答と日次の一致率は 1603 が作る。完了条件6',
    routingReason: 'approach_change',
  }),
  row(26712, 1703, 'plan_revision_requested', 'handover', {
    instruction:
      '質問「計画をどうするか」への回答により計画改訂が要求されました。選択: 決定どおりに計画を直す（計画の作成に戻り、決定に従って直す）。回答本文: PD1: revise。理由: 監督の判断（決定を出した本人）: 撮影は省かない。ユーザーの決まりで、画面に',
    routingReason: 'approach_change',
  }),
  row(27352, 1576, 'plan_revision_requested', 'handover', {
    instruction:
      '質問「計画をどうするか」への回答により計画改訂が要求されました。選択: 決定どおりに計画を直す（計画の作成に戻り、決定に従って直す）。回答本文: PD1: revise。理由: 決定 D7 どおりに直す。rapitas-backend/scripts/r',
    routingReason: 'approach_change',
  }),
  row(24976, 1576, 'verify_repair', 'implementation', {
    reason:
      '差分レビュー不合格: 受入基準1: [major] ポートが空いているだけで停止成功を返すため、元の dev.js や非リスニングの作業プロセスが残っていても終了コード0になる。（根拠: dev-stop.cjs の stopDevStack は `ok: !required.some((p) => busyPorts.includes(p))` だけで成功を決め、stopOwner の停止エラー、sweep-strays の失敗、bu',
  }),
  row(28068, 1665, 'verify_repair', 'implementation', {
    reason:
      'verify.md claims failure and the measured job failed too; repair is required. 未達: «gitleaks未実行 | ⚠️ ローカル未実行 | 必要版8.24.3なし。同じSHAのCI Secret scanningは成功» / «1. 判定モジュール | ❌ 未完了 | 遅れて見つかった指摘：否定文も競合解消目的と誤認する»',
  }),
  row(28072, 1665, 'verify_repair', 'implementation', {
    reason:
      'verify.md claims failure and the measured job failed too; repair is required. 未達: «否定・対象外・引用の誤認 | ❌ 未完了 | 前回表現は拒否するが「解く必要はない」は完了する» / «1. 判定モジュール、受入条件1・5 | ❌ 未完了 | 対象PRを解消目的と誤認し、完了呼出し1回»',
  }),
  row(28081, 1665, 'verify_repair', 'implementation', {
    reason:
      '差分レビュー不合格: 受入基準1: [major] 競合解消の過去の作業記録をタスク自身の目的と誤認し、別の成果物が必要なタスクを差分なしで完了できてしまう。（根拠: zero-diff-pr-completion.ts の namesConflictOf は AFFIRMATIVE_TAIL で「した」「済みではない単純な過去形」を許可し、head は引用符直後と NEGATION の語句だけを除外している。例えば「前提: 別タスクで',
  }),
  row(28089, 1665, 'verify_repair', 'implementation', {
    reason:
      'verify.md claims failure and the measured job failed too; repair is required. 未達: «1 | PR #1804 の競合を解消。ただし、この作業は本タスクの対象外。 | ❌ 誤完了» / «2 | 別タスクでPR #1804 の競合を解消。本タスクでは調査資料を更新する。 | ❌ 誤完了»',
  }),
  row(28100, 1665, 'verify_repair', 'implementation', {
    reason:
      'verify.md claims failure and the measured job failed too; repair is required. 未達: «1 | PR #1804 の競合を解消する。不要な変更は行わない。 | ❌ 誤除外» / «2 | PR #1804 の競合を解消する。既存のテストは削除しない。 | ❌ 誤除外»',
  }),
  row(28105, 1665, 'verify_repair', 'implementation', {
    reason:
      'verify.md claims failure and the measured job failed too; repair is required. 未達: «非必須security／ローカルgitleaks | ⚠️ 継続 | CIの2検査失敗、ローカルran=false» / «1. 判定モジュール | ❌ 未完了 | `zero-diff-pr-intent.ts:29`、目的以外の除外で対象外になる»',
  }),
  row(25938, 1600, 'verify_repair', 'implementation', {
    reason:
      'verify.md claims failure and the measured job failed too; repair is required. 未達: «F4 解放途中失敗の再現テストなし | ⚠️ テストは追加、ただし挙動に新しい欠陥 | `park-release.test.ts`「枠の書込み失敗では待機印を残し、再試行で枠を回収する」。再試行する本番の呼び出し元が無い（§残課題 / フ» / «2 runner 分割と待機への分岐 | ❌ 未完了 | 今回 `park-release.ts` が runner 経路でも throwOnError=true になり、枠書込みの一時失敗で枠を握ったまま待機印が残る（§残課題 / フォロ»',
  }),
  row(25695, 1681, 'verify_repair', 'implementation', {
    reason:
      'verify.md claims failure and the measured job failed too; repair is required. 未達: «WARNテスト自身のRED→GREEN | ⚠️ 未検証（WARNの対照実行記録なし） | 今回APIのRED対象は計測器ユニット1件だけ» / «AC4. 降順・段階外・入れ子をWARNで検査 | ❌ 未完了 | 集計ユニットには入れ子検査があるが、WARNの検査にはない»',
  }),
  row(31444, 1819, 'verify_repair', 'spec', {
    reason:
      'verify.md claims failure and the measured job failed too; repair is required. 未達: «分析の受入確認 | ❌ 未完了 | 0/7、§受入条件との対応» / «全件抽出・verify_repair一次分類 | ❌ 未完了 | research:138 は実測なし»',
  }),
  row(31366, 1813, 'verify_repair', 'spec', {
    reason:
      'verify.md claims failure and the measured job failed too; repair is required. 未達: «researchに衝突件数がない | ❌ 未完了 | 保存済み本文は未計測と記載、実測節なし» / «researchへ追記する | ❌ 未完了 | 最終GETでも実測節・ファイル別件数なし»',
  }),
  row(25755, 1683, 'plan_revision_requested', 'spec', {
    instruction:
      '質問「比が0.67で半減に届かないときの扱い」への回答により計画改訂が要求されました。選択: 完了条件を、例外の修正と蓄積比例の2段階(pr_ci_read・candidate_fetch)の半減に改め、残りは後続タスクにする（現在の差分を活かし、テストの更新と追加で完了する。見回り全体の半減は保証しない）。回答本文: Q1: A。理由: 同伴の選定の例外（完了が約1,000件を超えると SQLite の引数の上限で失敗し、同',
    routingReason: 'criteria_change',
  }),
  row(26420, 1661, 'plan_revision_requested', 'spec', {
    instruction:
      '質問「分割後の完了条件の完全一致と intake 規則の優先順位を決める」への回答により計画改訂が要求されました。選択: 規則による条件追加を認めて再計画する（受入条件6の完全一致を変更し、規則による追加・補正を許容する基準へ改訂する）。回答本文: Q1: B。理由: 監督の判断（このタスクの目的を決めた本人）: 推奨の A は選ばない。このタスクの目的は',
    routingReason: 'criteria_change',
  }),
  testsNotRun(27797, 1733, 'b3d46b2e-433f-47bc-ae50-f2c0bd200ee8', 'environment'),
  testsNotRun(30519, 1733, '2a0e9193-196e-427f-a845-74263514afe7', 'environment'),
  testsNotRun(30528, 1733, 'd0d46184-bb95-42ce-ab43-807bd431f29a', 'environment'),
  testsNotRun(30539, 1733, '52b7bcb1-1dc5-412e-a022-d7bea63fedd1', 'environment'),
  testsNotRun(30546, 1733, '87d719cd-4167-4df2-a0b3-d181c4b59ef2', 'environment'),
  testsNotRun(30548, 1733, 'f8fd608d-b095-46a8-adbc-5804769924c8', 'environment'),
  testsNotRun(30551, 1733, '6762a8d3-2ccc-4569-b9e2-1b250d6a3cc0', 'environment'),
  testsNotRun(30554, 1733, '7d51d765-4c6d-4c58-b840-b63dfa6bd76f', 'environment'),
  testsNotRun(30559, 1733, '80885891-501f-4ecb-8213-66ad21be3b07', 'environment'),
  row(31330, 1803, 'verify_repair', 'environment', {
    reason:
      'verify.md claims failure and the measured job failed too; repair is required. 未達: «手動・関連26ファイル | ❌ 失敗 | 200/232 | 24ファイル0・2ファイル1» / «基準コード・失敗2ファイル | ❌ 失敗 | 1/33 | 各1»',
  }),
  row(30348, 1628, 'verify_repair', 'environment', {
    reason:
      'verify.md claims failure and the measured job failed too; repair is required. 未達: «Test Backend | ⚠️ 未検証・保留 | 最新試行3もcancelled、最終集計なし» / «Frozen Install Verification | ⚠️ 未検証・保留 | 最新試行3もcancelled、最終集計なし»',
  }),
  row(30095, 1784, 'plan_revision_requested', 'environment', {
    instruction:
      '質問「停止の直し方」への回答により計画改訂が要求されました。選択: テストの実行だけ D-Bus に繋がせない（scripts の中で直す）（scripts/ci-gates.ts の3つのゲートと scripts/shuffle-test.ts の子プロセスの環境変数に DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent を足し、テストを添える。製品のコードは変えない。テストは実際の OS の鍵置き場を使わなくなる）。回答本文: Q1: A。理由: 監督(代理回答): A。原因の特定は根拠が揃っている(strace の pselect6',
    routingReason: 'approach_change',
  }),
  row(24481, 1619, 'verify_repair', 'report', {
    reason:
      'verify.md claims failure and the measured job failed too; repair is required. 未達: «5. ホーム画面の保留・再開表示 | ⚠️ 未検証（ホーム全体） | 部品は通過。保留・再開データ投入での画面確認なし» / «AC5-main | `rapitas-frontend/src/feature/tasks/components/TaskCard.tsx` | ❌ | 部品テストのみ。保留・再開データを与えたホーム全体の確認がない»',
  }),
  row(26257, 1697, 'verify_repair', 'report', {
    reason:
      'verify.md claims failure and the measured job failed too; repair is required. 未達: «verify.mdの記録 | ⚠️ 未検証（成功claim不成立） | 本文はAPI保存、件数不足は補作不可»',
  }),
  row(27265, 1709, 'verify_repair', 'report', {
    reason:
      'verify.md claims failure and the measured job failed too; repair is required. 未達: «性能・バンドルの差分計測 | ⚠️ 未計測 | 対応する受入条件なし。同期追記の定量評価は未実施» / «ローカルgitleaks | ⚠️ 未実行 | ran=false、8.24.3実行ファイルなし»',
  }),
  row(27471, 1713, 'verify_repair', 'report', {
    reason:
      'verify.md claims failure and the measured job failed too; repair is required. 未達: «Full Suite (Advisory) | ❌ fail（15テスト） | ❌ fail（17テスト。PR の15件をすべて含む） | 無関係（PR にだけ落ちるテストは0件）» / «security / workflow-lint / zizmor | ❌ fail | ❌ fail（run 46908993957） | 無関係（ワークフロー定義を変更していない）»',
  }),
  row(24353, 1554, 'plan_revision_requested', 'unclassified', {
    instruction:
      'develop の取り込み（1574 のテーマの枠の関所）のあとで、計画を次の3点だけ直してください。ほかの範囲は足さないでください。\n\n1. テーマの枠の関所との整合（受入条件のとおり CI 修正を先に取らせるため）\n   - 1574 で queue-dequeue-candidate.ts に isAwaitingThemeSlot（auto-run/parallel/slot/theme-',
  }),
  row(24575, 1569, 'plan_revision_requested', 'unclassified', {
    instruction:
      '質問「ソース分割が取り込み済み。計画をテスト分割だけに改めるか」への回答により計画改訂が要求されました。選択: テスト分割だけの計画に改める（ソースは変更せず、969行のテストの分割と共有モックの追加だけを行う）。回答本文: ## Q1: ソース分割が取り込み済み。計画をテスト分割だけに改めるか\n選択: テスト分割だけの計画に改める',
    routingReason: 'approach_change',
  }),
  testsNotRun(29879, 1714, '8dd4f4fd-0e0d-4c9d-b897-1ca08d72f476', 'unclassified'),
];
