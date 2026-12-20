/**
 * verify-claim.dependency-only.integration.test
 *
 * A dependency-only change measured for real (task 2097): a throw-away git
 * repository, the self-verification job of verification-job-runner, and the
 * recorded checks handed to checkVerifyClaim. No check is hand-built here, so a
 * broken wiring between the job and the claim shows up. Only the job's storage
 * and the runtime launch are replaced.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { validateVerify } from './phase-output-validator';
import { checkVerifyClaim, type MeasuredVerification } from './verify-claim';
import {
  claimBlock,
  report,
  job,
  ACCEPTED_WITHOUT_SNAPSHOT,
} from '../../tests/helpers/verify-claim-fixtures';
import { useUntrackedSpawn } from './claim-repo.test-support';
import {
  makeCatalogRepo,
  type CatalogRepo,
} from '../agents/verification/check-catalog/catalog-repo.fixture';

// The runtime-smoke stage is not what this test is about; the rest runs for real.
mock.module('../agents/verification/runtime-verification-stage', () => ({
  runRuntimeVerificationStage: async () => null,
}));
let plan = '';
const prisma = {
  task: { findUnique: async () => ({ title: 'T', description: '', acceptanceCriteria: null }) },
  agentExecution: { findFirst: async () => null },
};
mock.module('../../config/database', () => ({ prisma }));
mock.module('./workflow-file-utils', () => ({
  readWorkflowFile: async (_taskId: number, type: string) => (type === 'plan' ? plan : null),
}));
mock.module('../task/task-resolver', () => ({ resolvePreferredBaseBranch: async () => 'develop' }));
let finished: Record<string, unknown> = {};
mock.module('./verification-job-store', () => ({
  recordJobStart: async () => {},
  recordJobFinish: async (_taskId: number, _runId: string, outcome: Record<string, unknown>) => {
    finished = outcome;
  },
  findReusablePassingJob: async () => null,
}));
mock.module('./self-verification-activity', () => ({
  getActivityStore: () => ({ markStarted: () => {}, markFinished: () => {} }),
}));
mock.module('./self-check/self-review-once', () => ({
  PANEL_EVENTS: {},
  panelCorrelationId: () => 'c',
  runSelfReviewForJob: async () => undefined,
}));
mock.module('./verification-environment', () => ({ computeEnvironmentId: async () => 'env-1' }));
await useUntrackedSpawn();
const { beginVerificationRun, runVerificationGateAndRecord } =
  await import('./verification-job-runner');
let nextTaskId = 2097_000;

const manifest = (version: string) =>
  JSON.stringify({ name: 'f', private: true, dependencies: { a: `^${version}` } });
const lockfile = (version: string, recorded = version) =>
  JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'f', dependencies: { a: `^${recorded}` } },
      'node_modules/a': { version },
    },
  });
const NODE_TEST = "const { test } = require('node:test');\ntest('a', () => {});\n";

type Checks = NonNullable<NonNullable<MeasuredVerification['job']>['checks']>;
const repos: CatalogRepo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.cleanup();
});

/** Bump `a` to 1.2.0; `recorded` leaves a stale specifier in the lockfile. */
async function measure(
  planContent: string,
  recorded?: string,
): Promise<{ measured: MeasuredVerification; summary: string }> {
  const repo = makeCatalogRepo(
    {
      'package.json': manifest('1.0.0'),
      'package-lock.json': lockfile('1.0.0'),
      't/ok.test.cjs': NODE_TEST,
    },
    { withScripts: false },
  );
  repos.push(repo);
  repo.write('package.json', manifest('1.2.0'));
  repo.write('package-lock.json', lockfile('1.2.0', recorded));
  plan = planContent;
  const taskId = nextTaskId++;
  const { runId, cacheInputsBefore, keyBefore } = await beginVerificationRun(taskId, repo.dir);
  await runVerificationGateAndRecord(taskId, runId, repo.dir, cacheInputsBefore, keyBefore);
  // What the job stored is what the verifier's claim is judged against.
  const r = finished as { ok: boolean; unverifiable: boolean; summary: string; checks: Checks };
  const measured = job({ ok: r.ok, unverifiable: r.unverifiable, checks: r.checks });
  return { measured, summary: r.summary };
}

const find = (m: MeasuredVerification, name: string) => m.job!.checks!.find((c) => c.name === name);
const notRunClaim = claimBlock({ tests: { ran: false, failed: 0, passed: null } });
const PLAN = '# 実装計画\n\n依存の版を上げる。';
const verifyReport = report(notRunClaim, '| テスト | 未実行 | 依存の版上げのみ |').replace(
  '全テスト通過。',
  '版の検査が通過。',
);

describe('a dependency-only job, measured for real', () => {
  test('ロックと package.json の版上げは版の検査が載り受理される', async () => {
    const { measured } = await measure(PLAN);
    expect(find(measured, 'dependency-versions')).toMatchObject({ ran: true, ok: true });
    expect(checkVerifyClaim(notRunClaim, measured)).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);
    expect(validateVerify(verifyReport, PLAN, measured)).toMatchObject({ ok: true });
  }, 60000);

  test('版の検査が落ちるジョブは checkVerifyClaim が拒否する', async () => {
    const { measured } = await measure(PLAN, '1.0.0');
    expect(find(measured, 'dependency-versions')).toMatchObject({ ran: true, ok: false });
    expect(checkVerifyClaim(notRunClaim, measured)).toMatchObject({
      kind: 'rejected',
      code: 'job-not-ok',
    });
    expect(validateVerify(verifyReport, PLAN, measured).ok).toBe(false);
  }, 60000);

  test('依存だけの変更で名指しのテストを走らせて受理する', async () => {
    const { measured } = await measure(`${PLAN}\n\n## 検証\n\nt/ok.test.cjs が通る`);
    expect(find(measured, 'test')).toMatchObject({ ran: true, ok: true, passedCount: 1 });
    expect(find(measured, 'dependency-no-named-tests')).toBeUndefined();
    const claim = claimBlock({ tests: { ran: true, failed: 0, passed: 1 } });
    expect(checkVerifyClaim(claim, measured)).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);
  }, 60000);

  test('要約に版の検査の結果が載る', async () => {
    const { summary } = await measure(PLAN);
    expect(summary).toStartWith('自動検証: ');
    expect(summary).toContain('dependency-versions=ok');
  }, 60000);
});
