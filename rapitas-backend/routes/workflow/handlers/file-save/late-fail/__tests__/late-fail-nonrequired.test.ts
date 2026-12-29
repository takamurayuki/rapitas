/**
 * late-fail-nonrequired.test
 *
 * Task 1729: a report shaped like 1713's (failure claim, passing self
 * verification, only advisory checks ❌) arriving after the passing save is not
 * admitted as a failure; a required check's ❌ in the same shape still is.
 */
import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import {
  LATE_FAIL,
  PASS_REPORT,
  addRun,
  countCause,
  createVerifiedTask,
  readTask,
  readVerify,
  saveVerify,
} from './late-fail.fixture';

const { recordJobStart, recordJobFinish } =
  await import('../../../../../../services/workflow/verification-job-store');

const REPO_ROOT = resolve(import.meta.dir, '../../../../../../..');

const report = (rows: string) => `# 検証レポート

## 検証結果サマリ
全体判定: ⚠️ 一部失敗

## テスト結果
| 検査 | 判定 | 内容 |
| --- | --- | --- |
${rows}

\`\`\`json:verify-claim
{"version":1,"overall":"failure","runId":"r1729","sha":"abc","tests":{"ran":true,"failed":0,"passed":3}}
\`\`\`
`;

const ADVISORY_ROWS =
  '| Full Suite (Advisory) | ❌ | develop でも失敗 |\n| osv-scanner | ❌ | develop でも失敗 |';

async function verifiedTaskWithJob() {
  const task = await createVerifiedTask({
    workingDirectory: REPO_ROOT,
    acceptanceCriteria: JSON.stringify(['修正の回へ戻すかどうかをテストで固定する']),
  });
  await addRun(task.id, 'workflow-verifier');
  await recordJobStart(task.id, 'r1729', 'f', {
    operation: 'op',
    worktreePath: '/w',
    revision: 'abc',
  });
  await recordJobFinish(task.id, 'r1729', {
    status: 'completed',
    ok: true,
    unverifiable: false,
    checks: [{ name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 3, details: '' }],
  });
  return task;
}

describe('the fixture encryption key', () => {
  // NOTE: Without a key in the environment the save path falls through to the
  // OS keyring, which keyring-guard refuses once a process holds 1024+
  // descriptors (the main-sync PR's batched changed-tests run, #2395).
  test('comes from the environment, so no test here reaches the OS keyring', async () => {
    const { resolveEncryptionKey, getKeySource, __resetKeyCache } =
      await import('../../../../../../utils/common/encryption-key-resolver');
    __resetKeyCache();
    resolveEncryptionKey();
    expect(getKeySource()).toBe('env');
  });
});

describe('合格の保存後に届く failure 主張', () => {
  test('必須でない検査だけなら失敗として受け付けない', async () => {
    const task = await verifiedTaskWithJob();

    await expect(saveVerify(task.id, report(ADVISORY_ROWS))).rejects.toThrow(
      'Invalid workflow transition',
    );

    expect((await readTask(task.id)).workflowStatus).toBe('verify_done');
    expect(await readVerify(task.id)).toBe(PASS_REPORT);
    expect(await countCause(task.id, LATE_FAIL)).toBe(0);
    expect(await countCause(task.id, 'verify_repair')).toBe(0);
  });

  test('必須の検査が ❌ なら受け付けて差し戻す', async () => {
    const task = await verifiedTaskWithJob();

    const { body } = await saveVerify(
      task.id,
      report(`${ADVISORY_ROWS}\n| Test Backend | ❌ | 失敗 |`),
    );

    expect(body.lateFailAdmitted).toBe(true);
    expect(await countCause(task.id, LATE_FAIL)).toBe(1);
    expect(await countCause(task.id, 'verify_repair')).toBe(1);
  });

  test.each([
    '無関係かどうか不明',
    '非必須か未確認',
    '既存の失敗かは未調査',
    'whether it is unrelated is unknown',
    'pre-existing failure has not been confirmed',
    'not a pre-existing failure',
    'not  unrelated',
    '既存の失敗ではございません',
    '無関係とは限らない',
    '非必須とは断定できない',
    '無関係じゃない',
    "isn't unrelated",
  ])('免除理由が否定された後着報告は差し戻す: %s', async (note) => {
    const task = await verifiedTaskWithJob();
    const { body } = await saveVerify(task.id, report(`| New Check | ❌ | ${note} |`));

    expect(body.lateFailAdmitted).toBe(true);
    expect(await countCause(task.id, LATE_FAIL)).toBe(1);
    expect(await countCause(task.id, 'verify_repair')).toBe(1);
  });
});
