/**
 * repair-cause — verify-claim tests-not-run
 *
 * Task 1756: a bounce saying only that no test run was measured counted as a
 * verified capability gap, because the claim block's `"failed":0` row read as a
 * failure and the unmatched default was `capability`. 1712 (a documentation
 * change) was raised to premium by it.
 */
import { describe, test, expect } from 'bun:test';
import { classifyRepairCause, type RepairCauseKind } from './repair-cause';
import { checkVerifyClaim, type MeasuredJob } from './verify-claim';

const JOB_ID = '675b7a82-2834-4f0c-b697-3481a12f1896';

/** The rejection text of 1712, as stored on the bounce. */
const NOT_RUN = `verify-claim tests-not-run: job ${JOB_ID} has no passing, attributed test run (ran=false) «job ${JOB_ID} has no passing, attributed test run (ran=false)»`;

const CLAIM_BLOCK = [
  '```json:verify-claim',
  `{"version":1,"overall":"success","runId":"${JOB_ID}","sha":"abc123","tests":{"ran":false,"failed":0,"passed":null}}`,
  '```',
].join('\n');

const report = (...lines: string[]) => ['## 検証結果', ...lines, '', CLAIM_BLOCK].join('\n');

const FAILED_ROW = '| repair-cause の境界値テスト | ❌ 失敗 |';

/** The rejection exactly as checkVerifyClaim builds it, so a wording change fails here. */
function generatedRejection(testCheck: { ran: boolean }): string {
  const job: MeasuredJob = {
    runId: JOB_ID,
    status: 'completed',
    ok: true,
    revision: 'abc123',
    checks: [{ name: 'test', ran: testCheck.ran, ok: true, errorCount: 0 }],
  };
  const claim = CLAIM_BLOCK.replace('"ran":false', `"ran":${testCheck.ran}`);
  const verdict = checkVerifyClaim(claim, { job });
  if (verdict.kind !== 'rejected' || verdict.code !== 'tests-not-run') {
    throw new Error(`expected tests-not-run, got ${JSON.stringify(verdict)}`);
  }
  return verdict.message;
}

describe('classifyRepairCause — verify-claim tests-not-run', () => {
  test.each<[string, string, string | null | undefined, RepairCauseKind]>([
    [
      '1712 の形（主張ブロックと RED の散文）',
      NOT_RUN,
      report('修正前は3件のテストが失敗した。'),
      'unfounded',
    ],
    ['生成された文（ran=false）', generatedRejection({ ran: false }), report(), 'unfounded'],
    ['生成された文（passed 件数なし）', generatedRejection({ ran: true }), report(), 'unfounded'],
    [
      '引用部の無い定型文',
      `verify-claim tests-not-run: job ${JOB_ID} has no passing, attributed test run (ran=false)`,
      report(),
      'unfounded',
    ],
    ['本文が null', NOT_RUN, null, 'unfounded'],
    ['本文が未指定', NOT_RUN, undefined, 'unfounded'],
    ['本文が空文字', NOT_RUN, '', 'unfounded'],
    [
      'job の id に 429 を含んでも理由の文は判定しない',
      'verify-claim tests-not-run: job 4290aaaa-429 has no passing, attributed test run (ran=false)',
      report(),
      'unfounded',
    ],
    ['失敗テストの ❌ 行がある', NOT_RUN, report(FAILED_ROW), 'capability'],
    [
      '環境の失敗の ❌ 行がある',
      NOT_RUN,
      report('| E2E | ❌ 実行不可 | Playwright が未導入 |'),
      'infrastructure',
    ],
    [
      '要件の不備の ❌ 行がある',
      NOT_RUN,
      report('| 受入基準2 | ❌ 受入基準2が曖昧で検証不能 |'),
      'requirements',
    ],
    [
      '環境の失敗と失敗テストの ❌ 行が並ぶ',
      NOT_RUN,
      report('| E2E | ❌ 実行不可 | Playwright が未導入 |', FAILED_ROW),
      'capability',
    ],
    ['機械の検査の NG', 'typecheck=NG(3) test=NG(1)', report(), 'capability'],
    ['環境の失敗の理由', 'test=NG: connect ECONNREFUSED 127.0.0.1:5432', null, 'infrastructure'],
    ['追加の指摘が連結された理由', `${NOT_RUN} / extra`, report(), 'capability'],
    [
      '別の拒否コード',
      'verify-claim count-mismatch: tests.failed claimed 0, measured 1',
      report(),
      'capability',
    ],
  ])('%s', (_name, reason, verifyContent, kind) => {
    expect(classifyRepairCause({ reason, verifyContent }).kind).toBe(kind);
  });
});
