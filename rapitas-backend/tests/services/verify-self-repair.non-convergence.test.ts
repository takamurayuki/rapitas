/**
 * verify-self-repair non-convergence tests
 *
 * The cutoffs that stop a verify→implement loop which is not converging: repeated
 * criterion, repeated quoted evidence, and the same rejection reason in a row.
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import {
  attemptVerifyRepair,
  enqueue,
  escalateBlockedTask,
  mockPrisma,
  recordTransition,
  resetRepairMocks,
  writeWorkflowFile,
} from './verify-self-repair.fixture';
import { checkVerifyClaim, type MeasuredJob } from '../../services/workflow/verify-claim';
import { detectRepeatedEvidence } from '../../services/workflow/verify-repeat-evidence';

describe('attemptVerifyRepair non-convergence', () => {
  beforeEach(resetRepairMocks);

  // ---- 非収束打ち切り（task 619）----
  // task 614 実データ型のフィクスチャ: 基準1がパス、基準2が識別子で特定できる。
  const CRITERIA_JSON = JSON.stringify([
    'tests/services/test-triage.test.ts のすべてのテストが成功する',
    '`detectRepeatLoop` が bounce 回数との対応関係を検証する',
    '`escalateBlockedTask` が通知を送る',
  ]);
  const R1 =
    '受入基準1「tests/services/test-triage.test.ts のすべてのテストが成功する」が一切対応されていない';
  const R2 = 'detectRepeatLoop の phase_completed:* 除外が bounce 回数との対応関係を検証していない';
  const R3 =
    '受入基準1 に対して diff は test-triage.test.ts を一切変更しておらず、元原因にも触れていない';

  const withCriteria = () => {
    mockPrisma.task.findUnique.mockResolvedValue({
      themeId: 5,
      title: '対象タスク',
      acceptanceCriteria: CRITERIA_JSON,
    });
    mockPrisma.workflowFile.findFirst.mockResolvedValue({ id: 7 });
  };
  const priorRows = (...reasons: string[]) =>
    reasons.map((reason, i) => ({ metadata: JSON.stringify({ attempt: i + 1, max: 10, reason }) }));

  test('非収束: A→B→A（同一受入基準2回指摘）で bounce せずエスカレーションすること（受入基準1・2）', async () => {
    withCriteria();
    process.env.RAPITAS_VERIFY_NONCONVERGENCE_THRESHOLD = '2'; // 既定3だと2回指摘では打ち切らない
    mockPrisma.workflowTransition.findMany.mockResolvedValue(priorRows(R1, R2));

    const r = await attemptVerifyRepair(614, 'in_progress', R3, 'v');

    expect(r.bounced).toBe(false);
    // 実装フェーズへ戻さない（task.update も自走もフィードバック書込みも無し）
    expect(mockPrisma.task.updateMany).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(writeWorkflowFile).not.toHaveBeenCalled();
    // エスカレーション: verify_no_convergence + 「どの基準が何回」の detail
    expect(escalateBlockedTask).toHaveBeenCalledTimes(1);
    const eArgs = escalateBlockedTask.mock.calls[0] as unknown as unknown[];
    expect((eArgs[1] as { id: number }).id).toBe(614);
    expect(eArgs[2]).toBe('verify_no_convergence');
    expect(eArgs[4]).toContain('受入基準1');
    expect(eArgs[4]).toContain('2回');
    // 判定根拠が専用 cause の遷移 metadata に残ること
    expect(recordTransition).toHaveBeenCalledTimes(1);
    const rt = recordTransition.mock.calls[0][0] as {
      cause: string;
      metadata: {
        criterionIndex: number;
        count: number;
        reason: string;
        previousCriteria: number[];
        currentCriteria: number[];
      };
    };
    expect(rt.cause).toBe('verify_repair_non_convergence');
    expect(rt.metadata.criterionIndex).toBe(1);
    expect(rt.metadata.count).toBe(2);
    expect([rt.metadata.previousCriteria, rt.metadata.currentCriteria]).toEqual([[2], [1]]);
    expect(rt.metadata.reason).toBe(R3);
    // task 705: cutoffRecorded=true tells callers this call already recorded
    // its own terminal transition — they must NOT record verify_validation_failed too.
    expect(r.cutoffRecorded).toBe(true);
  });

  // task 914 実データ（2026-09-16）: 受入基準に載らない plan 項目「POSIX 統合テスト」の
  // ❌ 行を検証者が毎回そのまま書き、基準トークン照合は何も拾えず 16 回差し戻された。
  test('同一の引用付き指摘が閾値回続けば、基準照合に依らず打ち切ること（task 914）', async () => {
    withCriteria();
    process.env.RAPITAS_VERIFY_NONCONVERGENCE_THRESHOLD = '3';
    const reason914 =
      'verify.md self-contradicts: claims all tests pass while body contains failure signals (❌ «§8 POSIX統合テスト・CI実測 | ❌ 未確認 | 該当ファイル不存在»). Verifier likely hallucinated success — re-run with stricter test-honesty prompt.';
    mockPrisma.workflowTransition.findMany.mockResolvedValue(priorRows(reason914, reason914));
    mockPrisma.userSettings.findFirst.mockResolvedValue({ verifyRepairLimit: 10 });
    mockPrisma.workflowTransition.count.mockResolvedValue(2);

    const r = await attemptVerifyRepair(914, 'in_progress', reason914, 'v');

    expect(r.bounced).toBe(false);
    expect(r.cutoffRecorded).toBe(true);
    expect(mockPrisma.task.updateMany).not.toHaveBeenCalled();
    expect(escalateBlockedTask).toHaveBeenCalledTimes(1);
    const eArgs = escalateBlockedTask.mock.calls[0] as unknown as unknown[];
    expect(eArgs[2]).toBe('verify_no_convergence');
    expect(eArgs[4]).toContain('POSIX統合テスト');
    expect(eArgs[4]).toContain('3回');
    const rt = recordTransition.mock.calls[0][0] as {
      cause: string;
      metadata: { repeatedEvidence?: string; count: number; criterionIndex?: number };
    };
    expect(rt.cause).toBe('verify_repair_non_convergence');
    expect(rt.metadata.repeatedEvidence).toContain('POSIX統合テスト');
    expect(rt.metadata.count).toBe(3);
    expect(rt.metadata.criterionIndex).toBeUndefined();
  });

  test('引用の無い旧形式の同一理由は、引用検知ではなく同じ理由の連続で打ち切ること', async () => {
    withCriteria();
    process.env.RAPITAS_VERIFY_NONCONVERGENCE_THRESHOLD = '3';
    const legacy =
      'verify.md self-contradicts: claims all tests pass while body contains failure signals (❌). Verifier likely hallucinated success — re-run with stricter test-honesty prompt.';
    mockPrisma.workflowTransition.findMany.mockResolvedValue(priorRows(legacy, legacy, legacy));
    mockPrisma.userSettings.findFirst.mockResolvedValue({ verifyRepairLimit: 10 });
    mockPrisma.workflowTransition.count.mockResolvedValue(3);

    const r = await attemptVerifyRepair(914, 'in_progress', legacy, 'v');

    expect(detectRepeatedEvidence(legacy, [legacy, legacy, legacy], 3).cutoff).toBe(false);
    expect(r.bounced).toBe(false);
    expect(r.repeatedReasonCutoff).toBe(true);
  });

  test('収束中: 毎回異なる指摘（A→B→C）は回数に関わらず bounce を継続すること（受入基準3）', async () => {
    withCriteria();
    mockPrisma.workflowTransition.findMany.mockResolvedValue(priorRows(R1, R2));
    // ユーザー設定で上限を大きくし、回数では切られない状況を再現
    mockPrisma.userSettings.findFirst.mockResolvedValue({ verifyRepairLimit: 10 });
    mockPrisma.workflowTransition.count.mockResolvedValue(2);

    const r = await attemptVerifyRepair(
      614,
      'in_progress',
      'escalateBlockedTask の通知が送られていない',
      'v',
    );

    expect(r.bounced).toBe(true);
    expect(escalateBlockedTask).not.toHaveBeenCalled();
    const rt = recordTransition.mock.calls[0][0] as { cause: string };
    expect(rt.cause).toBe('verify_repair');
  });

  test('fail-open: 過去理由の読取り(findMany)が reject しても bounce を継続すること（受入基準4）', async () => {
    withCriteria();
    mockPrisma.workflowTransition.findMany.mockImplementation(() =>
      Promise.reject(new Error('db down')),
    );

    const r = await attemptVerifyRepair(614, 'in_progress', R3, 'v');

    expect(r.bounced).toBe(true);
    expect(escalateBlockedTask).not.toHaveBeenCalled();
  });

  test('fail-open: acceptanceCriteria が無ければ受入基準の判定をせず bounce すること（受入基準4）', async () => {
    // 既定 findUnique は acceptanceCriteria を含まない（既存ケースと同じ）
    mockPrisma.workflowFile.findFirst.mockResolvedValue({ id: 7 });
    mockPrisma.workflowTransition.findMany.mockResolvedValue(priorRows(R1, R2));

    const r = await attemptVerifyRepair(614, 'in_progress', R3, 'v');

    expect(r.bounced).toBe(true);
    expect(escalateBlockedTask).not.toHaveBeenCalled();
  });

  test('fail-open: 基準を特定できない汎用文言では受入基準の打ち切りをしないこと（受入基準4）', async () => {
    withCriteria();
    mockPrisma.workflowTransition.findMany.mockResolvedValue(
      priorRows('受入基準を満たしていません', '差分が不足しています'),
    );

    const r = await attemptVerifyRepair(614, 'in_progress', '説明と実装が合いません', 'v');

    expect(r.bounced).toBe(true);
    expect(escalateBlockedTask).not.toHaveBeenCalled();
  });

  // task 832: 非収束判定 (detectRepairNonConvergence) も countPriorRepairs と
  // 同じ窓境界 (question_resolved 等) を共有していること — 複製クエリのまま
  // だと ActivityLog/WorkflowTransition の境界追加が非収束判定に反映されない。
  test('非収束判定の過去理由クエリも question_resolved 境界でスコープされること', async () => {
    withCriteria();
    const resolvedAt = new Date('2026-01-06T00:00:00Z');
    mockPrisma.workflowTransition.findFirst.mockResolvedValue({
      cause: 'question_resolved',
      createdAt: resolvedAt,
    });
    mockPrisma.workflowTransition.findMany.mockResolvedValue(priorRows(R1, R2));

    await attemptVerifyRepair(614, 'in_progress', R3, 'v');

    const findManyArgs = mockPrisma.workflowTransition.findMany.mock.calls[0][0] as {
      where: { createdAt?: { gt: Date } };
    };
    expect(findManyArgs.where.createdAt?.gt).toEqual(resolvedAt);
  });
});

describe('attemptVerifyRepair same reason in a row (task 1797)', () => {
  /** The rejection exactly as checkVerifyClaim builds it for one self-verify run. */
  const notRun = (runId: string): string => {
    const job: MeasuredJob = {
      runId,
      status: 'completed',
      ok: true,
      revision: 'abc1234',
      checks: [{ name: 'test', ran: false, ok: true, errorCount: 0 }],
    };
    const claim = [
      '```json:verify-claim',
      `{"version":1,"overall":"success","runId":"${runId}","sha":"abc1234","tests":{"ran":false,"failed":0,"passed":null}}`,
      '```',
    ].join('\n');
    const verdict = checkVerifyClaim(claim, { job });
    if (verdict.kind !== 'rejected' || verdict.code !== 'tests-not-run') {
      throw new Error(`expected tests-not-run, got ${JSON.stringify(verdict)}`);
    }
    return verdict.message;
  };
  const RUN_1 = notRun('675b7a82-2834-4f0c-b697-3481a12f1896');
  const RUN_2 = notRun('0d1e2f3a-9b8c-4d7e-a6f5-112233445566');
  const RUN_3 = notRun('f4a1c9e0-1111-4222-8333-944455556666');

  const rows = (...reasons: string[]) =>
    reasons.map((reason) => ({ metadata: JSON.stringify({ reason }) }));

  // Reset per attempt: a bounce moves the shared task state, which would read as stale next time.
  const attempt = async (reason: string, prior: { metadata: string | null }[]) => {
    resetRepairMocks();
    mockPrisma.workflowFile.findFirst.mockResolvedValue({ id: 7 });
    mockPrisma.userSettings.findFirst.mockResolvedValue({ verifyRepairLimit: 10 });
    mockPrisma.workflowTransition.findMany.mockResolvedValue(prior);
    mockPrisma.workflowTransition.count.mockResolvedValue(prior.length);
    return attemptVerifyRepair(1733, 'in_progress', reason, 'v');
  };

  const cutoffRow = () =>
    recordTransition.mock.calls[0][0] as {
      cause: string;
      metadata: {
        reason: string;
        repeatedReason?: string;
        repeatedReasonCount?: number;
        stopDetail?: string;
        repeatedEvidence?: string;
      };
    };

  test('runId だけが違う理由は3回目で止まり、止めた理由と本文を記録する（受入基準1）', async () => {
    expect(RUN_1).not.toBe(RUN_2);

    const r = await attempt(RUN_3, rows(RUN_1, RUN_2));

    expect(r).toEqual({ bounced: false, cutoffRecorded: true, repeatedReasonCutoff: true });
    expect(mockPrisma.task.updateMany).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    const row = cutoffRow();
    expect(row.cause).toBe('verify_repair_non_convergence');
    expect(row.metadata.reason).toBe(RUN_3);
    expect(row.metadata.repeatedReason).toBe(RUN_3);
    expect(row.metadata.repeatedReasonCount).toBe(3);
    expect(row.metadata.stopDetail).toContain('3回');
    expect(row.metadata.stopDetail).toContain('tests-not-run');
    expect(row.metadata.stopDetail).not.toContain('受入基準');
    const eArgs = escalateBlockedTask.mock.calls[0] as unknown as unknown[];
    expect(eArgs[2]).toBe('verify_no_convergence');
    expect(eArgs[4]).toBe(row.metadata.stopDetail);
    expect(eArgs[6]).toEqual({ repeatable: true });
  });

  test.each<[string, string[]]>([
    ['数値', ['1001', '1002', '1003']],
    ['短い数値', ['7', '8', '9']],
    ['UUID でない英数字', ['run_8fk2j9', 'run_3hd7q1', 'run_5mz0p4']],
  ])('%s の runId だけが違う理由も3回目で止まる（受入基準1）', async (_name, ids) => {
    const [first, second, third] = ids.map(notRun);
    const r = await attempt(third, rows(first, second));
    expect(r.repeatedReasonCutoff).toBe(true);
    expect(cutoffRow().metadata.repeatedReasonCount).toBe(3);
  });

  test.each<[string, string[]]>([
    ['run %s times without success', ['1000', '1001', '1002']],
    ['Failed to run %s tests', ['1200', '1100', '1000']],
    ['Could not run %s checks', ['90000', '80000', '70000']],
  ])('件数が変わる理由は数え直して止めない（受入基準3）: %s', async (shape, counts) => {
    const [first, second, third] = counts.map((n) => shape.replace('%s', n));
    const r = await attempt(third, rows(first, second));
    expect(r.repeatedReasonCutoff).toBeUndefined();
    expect(r.bounced).toBe(true);
  });

  test('引用の無い理由も3回目で止まる', async () => {
    const dirty = 'PR #1718 が競合しています (mergeStateStatus=DIRTY)';
    const r = await attempt(dirty, rows(dirty, dirty));
    expect(r.repeatedReasonCutoff).toBe(true);
  });

  test('2回目はまだ止めない', async () => {
    expect((await attempt(RUN_2, rows(RUN_1))).bounced).toBe(true);
  });

  test('毎回違う理由は4回を超えても止めない（受入基準2）', async () => {
    const prior = rows('差分が空です', '説明がありません', '型が合いません', '文言が違います');

    const r = await attempt('設定が読まれていません', prior);

    expect(r.bounced).toBe(true);
    expect(escalateBlockedTask).not.toHaveBeenCalled();
  });

  test('理由が変わると数え直し、新しい理由が3回続くと止まる（受入基準3）', async () => {
    const [a, b] = ['差分が空です', '説明がありません'];
    expect((await attempt(b, rows(a, a))).bounced).toBe(true);
    expect((await attempt(a, rows(a, a, b))).bounced).toBe(true);
    expect((await attempt(b, rows(a, a, b))).bounced).toBe(true);
    recordTransition.mockClear();
    expect((await attempt(b, rows(a, a, b, b))).repeatedReasonCutoff).toBe(true);
    expect(cutoffRow().metadata.repeatedReasonCount).toBe(3);
  });

  test.each<[string, (name: string) => string]>([
    ['パス付き', (name) => `tests/${name}.test.ts failed`],
    ['長い拡張子', (name) => `${name}.desktop failed`],
    ['数字始まりの拡張子', (name) => `${name}.7z failed`],
  ])('16進のファイル名（%s）だけが違う指摘は継続する（受入基準2・3）', async (_name, failed) => {
    const [a, b, c] = ['abc1234', 'abc1235', 'abc1236'].map(failed);
    expect((await attempt(c, rows(a, b))).bounced).toBe(true);
    expect((await attempt(b, rows(a, a))).bounced).toBe(true);
    expect((await attempt(b, rows(a, a, b))).bounced).toBe(true);
    expect(escalateBlockedTask).not.toHaveBeenCalled();
  });

  test.each<[string, string[], boolean]>([
    ['同時刻の末尾が別の理由なら数え直す', ['A', 'A', 'B'], true],
    ['同時刻の末尾が同じ理由なら止める', ['B', 'A', 'A'], false],
  ])('%s（id 順で数える）', async (_name, inIdOrder, bounced) => {
    resetRepairMocks();
    mockPrisma.workflowFile.findFirst.mockResolvedValue({ id: 7 });
    mockPrisma.userSettings.findFirst.mockResolvedValue({ verifyRepairLimit: 10 });
    mockPrisma.workflowTransition.count.mockResolvedValue(3);
    // The rows share one createdAt: only an id tie-break gives a defined order, so without it
    // the database may return them in any order (reversed here).
    const stored = inIdOrder.map((reason) => ({ metadata: JSON.stringify({ reason }) }));
    mockPrisma.workflowTransition.findMany.mockImplementation(((args: { orderBy: unknown }) =>
      Promise.resolve(
        JSON.stringify(args.orderBy).includes('"id":"asc"') ? stored : [...stored].reverse(),
      )) as never);

    expect((await attemptVerifyRepair(1733, 'in_progress', 'A', 'v')).bounced).toBe(bounced);
  });

  test.each<[string, string | null]>([
    ['壊れた JSON', '{bad'],
    ['理由の無い metadata', '{}'],
    ['null の metadata', null],
    ['JSON の null', 'null'],
  ])('%s の行は連続を切る', async (_name, metadata) => {
    const a = '差分が空です';
    const r = await attempt(a, [...rows(a, a), { metadata }]);
    expect(r.bounced).toBe(true);
    expect(escalateBlockedTask).not.toHaveBeenCalled();
  });

  test('既存の信号も成立する場合は両方を記録し、毎回通知にする', async () => {
    const reason = 'verify.md self-contradicts (❌ «§8 POSIX統合テスト | ❌ 未確認»).';

    const r = await attempt(reason, rows(reason, reason));

    expect(r.repeatedReasonCutoff).toBe(true);
    const { metadata } = cutoffRow();
    expect(metadata.repeatedEvidence).toContain('POSIX統合テスト');
    expect(metadata.repeatedReasonCount).toBe(3);
    expect(metadata.stopDetail).toContain('同じ検証指摘');
    expect(metadata.stopDetail).toContain('残りの回数を使わず');
  });

  test('既存の信号だけの打ち切りは毎回通知にしない', async () => {
    const quoted = (head: string) => `${head} (❌ «§8 POSIX統合テスト | ❌ 未確認»).`;

    const r = await attempt(quoted('三回目'), rows(quoted('一回目'), quoted('二回目')));

    expect(r).toEqual({ bounced: false, cutoffRecorded: true });
    expect(cutoffRow().metadata.repeatedReason).toBeUndefined();
    expect((escalateBlockedTask.mock.calls[0] as unknown as unknown[])[6]).toBeUndefined();
  });
});
