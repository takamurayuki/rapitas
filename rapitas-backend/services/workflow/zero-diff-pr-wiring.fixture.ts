/**
 * zero-diff-pr-wiring.fixture
 *
 * Reports and measured jobs of the zero-diff wiring tests. No mocks and no
 * database: the test file owns those.
 */
import { mergeChecks } from '../agents/verification/verifier-project-lint';
import type { MeasuredVerification } from './verify-claim';

/** The transition causes these tests read back. */
export const auditCauses = [
  'zero_diff_pr_verified',
  'conflict_resolution_completed',
  'verify_no_changes',
  'verify_review_admitted',
];

export const title = 'PR #42 の競合を解消';
export const head = 'a'.repeat(40);
export const prHead = 'b'.repeat(40);

/** The `gh pr view` answer for an open, mergeable PR. */
export const openPr = {
  number: 42,
  state: 'OPEN',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  headRefOid: prHead,
  mergedAt: null,
};

/** The `gh pr view` answer while GitHub is still computing mergeability. */
export const unknown = async () => JSON.stringify({ ...openPr, mergeable: 'UNKNOWN' });

/** The verifier step every save in these tests performs. */
export const transition = {
  role: 'verifier' as const,
  nextStatus: 'verify_done' as const,
  outputFile: 'verify' as const,
};

/** A conflict-resolution report claiming success without a test run. */
export const report = [
  '# 検証レポート',
  '## 検証結果サマリ',
  '検証成功。',
  '## テスト結果',
  '差分0件のためテストは適用外。',
  '## チェックリスト',
  '- 競合解消の状態を確認。',
  '```json:verify-claim',
  JSON.stringify({
    version: 1,
    overall: 'success',
    runId: 'zero-diff-run',
    sha: head,
    tests: { ran: false, failed: 0, passed: null },
  }),
  '```',
].join('\n');

export const measured: MeasuredVerification = {
  job: {
    runId: 'zero-diff-run',
    status: 'completed',
    ok: true,
    revision: head,
    checks: [mergeChecks('test', [])],
  },
};

/** An ordinary success: the claim and the job both report an executed test run. */
export const executedReport = report.replace(
  '"ran":false,"failed":0,"passed":null',
  '"ran":true,"failed":0,"passed":3',
);
export const executedMeasured: MeasuredVerification = {
  job: {
    ...measured.job!,
    checks: [{ name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 3 }],
  },
};
