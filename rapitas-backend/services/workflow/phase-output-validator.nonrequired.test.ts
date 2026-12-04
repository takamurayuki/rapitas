/**
 * phase-output-validator.nonrequired.test
 *
 * Task 1729: the case table of what goes back to repair when a `failure` claim
 * rests on non-required CI checks or on notes with no acceptance criterion.
 */
import { describe, expect, test } from 'bun:test';
import { validateVerify } from './phase-output-validator';
import type { MeasuredJob, MeasuredVerification, VerifyExemptionContext } from './verify-claim';

const EXEMPTION: VerifyExemptionContext = {
  requiredNames: [
    'Test Backend',
    'test-backend',
    'Rust Security Audit',
    'rust-security',
    'Secret scanning',
    'gitleaks',
    'Lint GitHub Actions workflows',
    'actionlint',
  ],
  nonRequiredNames: ['Full Suite (Advisory)', 'security', 'zizmor', 'osv-scanner'],
  criteria: [
    '修正の回へ戻すかどうかを、ケースの表のテストで固定する',
    '一覧が読めないときは、今までどおり全部を数える',
  ],
};

const JOB: MeasuredJob = {
  runId: 'r1',
  status: 'completed',
  ok: true,
  unverifiable: false,
  revision: 'abc',
  checks: [{ name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 42 }],
};

const measured = (over: Partial<MeasuredVerification> = {}): MeasuredVerification => ({
  job: JOB,
  exemption: EXEMPTION,
  ...over,
});

const claim = (tests = { ran: true, failed: 0, passed: 42 as number | null }) =>
  '```json:verify-claim\n' +
  JSON.stringify({ version: 1, overall: 'failure', runId: 'r1', sha: 'abc', tests }) +
  '\n```';

const report = (body: string, block = claim()) => `# 検証レポート

## 検証結果サマリ
全体判定: ⚠️ 一部失敗

## テスト結果
自己検証は 42 件通過。

## チェックリスト消化状況
| 項目 | 判定 |
| --- | --- |
| 分類関数 | ✅ 完了 |

${body}

${block}
`;

const ADVISORY = '| Full Suite (Advisory) | ❌ | develop でも失敗 |';

const returns: Array<[string, string]> = [
  ['必須の検査の行が ❌', '- ❌ Test Backend が失敗'],
  ['必須の検査の行は「無関係」「既存の失敗」でも数える', '- ❌ Test Backend（無関係・既存の失敗）'],
  ['必須の job 名だけの行', '- ❌ gitleaks 未実行（対応する完了条件なし）'],
  ['完了条件の番号の行', '- ❌ 受入基準2 が未達（無関係）'],
  ['行頭の番号の行', '| 1 | ❌ 未完了 | 無関係 |'],
  ['条件の節の中の行', '## 受入条件の充足\n- ❌ zizmor の扱い'],
  ['条件の表の中の行', '| 受入基準 | 判定 |\n| --- | --- |\n| zizmor の扱い | ❌ |'],
  ['番号の無い条件文の行は言葉で逃げられない', '- ❌ 一覧が読めないときは全部を数える（無関係）'],
  ['未知の検査名で明示の無い行', '- ❌ Some New Check が失敗'],
  ['「無関係ではない」は明示ではない', '- ❌ 追加の確認は無関係ではない'],
  ['Rust Security Audit は security に含めない', '- ❌ Rust Security Audit が失敗'],
  ['裸の security を含むだけの文は免除しない', '- ❌ security の脆弱性が残る'],
  ['ファイルパスの security/ は検査名ではない', '- ❌ src/security/auth.ts が壊れた'],
  ['先頭が security/ の相対パスも検査名ではない', '- ❌ security/auth.ts が壊れた'],
  ['必須と必須でない名前が同じ行', '- ❌ zizmor と Test Backend が失敗'],
  ['残課題節だけの必須の行', `${ADVISORY}\n\n## 残課題\n- ❌ Test Backend が失敗`],
  ['行抽出から外れる行の必須の名前', `${ADVISORY}\n\n**⚠️ 一部失敗**: Test Backend が赤`],
  ['見出しに書いた完了条件の失敗', `${ADVISORY}\n\n### ❌ 受入基準1 未達`],
];

const passes: Array<[string, string]> = [
  ['必須でない検査だけが ❌', ADVISORY],
  ['「対応する完了条件なし」の ⚠️ 行だけ', '- ⚠️ 性能の計測: 対応する完了条件なし'],
  ['「対応する受入基準なし」の ⚠️ 行だけ', '- ⚠️ 性能の計測（対応する受入基準なし）'],
  ['「無関係」と明示した行', '- ❌ 別画面の警告（無関係）'],
  ['残課題節の必須でない行だけ', '## 残課題\n- ⚠️ osv-scanner の指摘'],
  ['security の子と裸の osv-scanner', '- ❌ security / zizmor\n- ❌ osv-scanner'],
  ['security だけのセル', '| security | ❌ |'],
  ['解消済みの必須の行は数えない', `${ADVISORY}\n- ❌ Test Backend 初回失敗・解消済み`],
  ['1713 の形', `${ADVISORY}\n| zizmor | ❌ | develop でも失敗 |`],
];

describe('修正の回へ戻すケース', () => {
  test.each([
    '無関係かどうか不明',
    '非必須か未確認',
    '既存の失敗かは未調査',
    'whether it is unrelated is unknown',
    'pre-existing failure has not been confirmed',
    'not exactly unrelated',
    'hardly unrelated',
    ...[
      '無関係',
      '必須でない',
      '必須ではない',
      '非必須',
      '対応する完了条件なし',
      '対応する受入条件なし',
      '対応する受入基準なし',
      '既存の失敗',
    ].flatMap((marker) => [
      `${marker}か？`,
      `${marker}かもしれない`,
      `${marker}の可能性`,
      `未確認: **${marker}**`,
    ]),
    ...['unrelated', 'not required', 'pre-existing failure'].flatMap((marker) => [
      `Is it ${marker}?`,
      `possibly ${marker}`,
      `may be ${marker}`,
      `${marker} is unconfirmed`,
      `whether it is **${marker}**`,
      `${marker} has not yet been verified`,
    ]),
  ])('疑問・未確認の免除理由は数える: %s', (note) => {
    expect(
      validateVerify(report(`- ❌ Extra check failed; ${note}`), undefined, measured()).ok,
    ).toBe(false);
  });

  test.each([
    'not a pre-existing failure',
    'not pre-existing failure',
    'not  a  pre-existing failure',
    'NOT\tA\tPRE-EXISTING FAILURE',
    'not unrelated',
    'not  unrelated',
    'not\tunrelated',
    'not **unrelated**',
    'not `pre-existing failure`',
    'not not required',
    'not  not-required',
    '既存の失敗ではない',
    '既存の失敗 ではない',
    '無関係 ではない',
    '対応する完了条件なしではない',
    '既存の失敗ではございません',
    '既存の失敗でございません',
    '無関係とは限らない',
    '非必須とは断定できない',
    '無関係じゃない',
    '無関係じゃありません',
    '必須ではないとは言い切れない',
    '対応する受入条件なしとは判断できない',
    '**既存の失敗** ではございません',
    '非必須とも言えない',
    "isn't unrelated",
    'isn’t unrelated',
    "aren't **unrelated**",
    "wasn't a pre-existing failure",
    "isn't not required",
    'not necessarily unrelated',
  ])('否定した免除理由は数える: %s', (note) => {
    expect(validateVerify(report(`- ❌ New Check: ${note}`), undefined, measured()).ok).toBe(false);
  });

  test.each(returns)('%s', (_name, body) => {
    const result = validateVerify(report(body), undefined, measured());
    expect(result.ok).toBe(false);
    expect(result.summary).toContain('verify.md claims failure');
  });

  test.each([
    ['zizmor', 'zizmor の指摘を解消する'],
    ['Full Suite (Advisory)', 'Full Suite (Advisory) の回帰テストを通す'],
  ])('非必須でも完了条件に対応する %s の失敗は戻す', (name, criterion) => {
    const context = { ...EXEMPTION, criteria: [criterion] };
    const body = `| ${criterion} | ❌ | ${name} は必須でない |`;
    expect(validateVerify(report(body), undefined, measured({ exemption: context })).ok).toBe(
      false,
    );
  });

  test.each([
    ['ジョブが ok=false', measured({ job: { ...JOB, ok: false } })],
    ['ジョブが未完了', measured({ job: { ...JOB, status: 'failed' } })],
    ['ジョブが判定不能', measured({ job: { ...JOB, unverifiable: true } })],
    ['exemption が無い', measured({ exemption: undefined })],
  ])('必須でない行だけでも %s なら戻す', (_name, m) => {
    expect(validateVerify(report(ADVISORY), undefined, m).ok).toBe(false);
  });

  test('テスト未実行は戻す', () => {
    const job = { ...JOB, checks: [{ name: 'test', ran: false, errorCount: 0 }] };
    const block = claim({ ran: false, failed: 0, passed: null });
    expect(validateVerify(report(ADVISORY, block), undefined, measured({ job })).ok).toBe(false);
  });

  test('ジョブが無ければ戻す', () => {
    expect(validateVerify(report(ADVISORY), undefined, measured({ job: null })).ok).toBe(false);
  });

  test('失敗を主張するのに未達の行が無ければ戻す', () => {
    expect(validateVerify(report('追加の検査が落ちた。'), undefined, measured()).ok).toBe(false);
  });
});

describe('修正の回へ戻さないケース', () => {
  test.each([
    'pre-existing failure',
    'a pre-existing failure',
    'unrelated',
    '**unrelated**',
    'not required',
    'not-required',
    '既存の失敗',
  ])('肯定した免除理由は数えない: %s', (note) => {
    expect(validateVerify(report(`- ❌ New Check: ${note}`), undefined, measured()).ok).toBe(true);
  });

  test.each(passes)('%s', (_name, body) => {
    const result = validateVerify(report(body), undefined, measured());
    expect(result.summary).not.toContain('claims failure');
    expect(result.ok).toBe(true);
  });
});
