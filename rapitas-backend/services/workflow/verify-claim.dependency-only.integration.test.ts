/**
 * verify-claim.dependency-only.integration.test
 *
 * A dependency-only change measured for real (task 2097): a throw-away git
 * repository, runAutomatedVerification, and its checks handed to
 * checkVerifyClaim. No check is hand-built here, so a broken wiring between the
 * job and the claim shows up.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { checkVerifyClaim, type MeasuredVerification } from './verify-claim';
import {
  claimBlock,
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
await useUntrackedSpawn();
const { runAutomatedVerification } = await import('../agents/verification/automated-verifier');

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
  const r = await runAutomatedVerification(repo.dir, { planContent, acceptanceCriteria: [] });
  const measured = job({ ok: r.ok, unverifiable: r.unverifiable, checks: r.checks });
  return { measured, summary: r.summary };
}

const find = (m: MeasuredVerification, name: string) => m.job!.checks!.find((c) => c.name === name);
const notRunClaim = claimBlock({ tests: { ran: false, failed: 0, passed: null } });
const PLAN = '# 実装計画\n\n依存の版を上げる。';

describe('a dependency-only job, measured for real', () => {
  test('ロックと package.json の版上げは版の検査が載り受理される', async () => {
    const { measured } = await measure(PLAN);
    expect(find(measured, 'dependency-versions')).toMatchObject({ ran: true, ok: true });
    expect(checkVerifyClaim(notRunClaim, measured)).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);
  }, 60000);

  test('版の検査が落ちるジョブは checkVerifyClaim が拒否する', async () => {
    const { measured } = await measure(PLAN, '1.0.0');
    expect(find(measured, 'dependency-versions')).toMatchObject({ ran: true, ok: false });
    expect(checkVerifyClaim(notRunClaim, measured)).toMatchObject({
      kind: 'rejected',
      code: 'job-not-ok',
    });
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
