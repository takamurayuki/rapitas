/**
 * verify-claim.docs-only.integration.test
 *
 * Documentation-only changes measured for real (task 1713): a throw-away git
 * repository, runAutomatedVerification with the real plan text and criteria,
 * and its checks handed to checkVerifyClaim. No check is hand-built here, so
 * a broken wiring between the job and the claim shows up.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { checkVerifyClaim, type MeasuredJob, type MeasuredVerification } from './verify-claim';
import {
  claimBlock,
  job,
  ACCEPTED_WITHOUT_SNAPSHOT,
} from '../../tests/helpers/verify-claim-fixtures';
import {
  createRepoPool,
  makeDocsClaimRepo,
  useUntrackedSpawn,
  type DocScripts,
  type DocsClaimRepo,
} from './claim-repo.test-support';

// The runtime-smoke stage is not what this test is about; the rest runs for real.
mock.module('../agents/verification/runtime-verification-stage', () => ({
  runRuntimeVerificationStage: async () => null,
}));
await useUntrackedSpawn();
const { runAutomatedVerification } = await import('../agents/verification/automated-verifier');

const NODE_TEST = "const { test } = require('node:test');\nconst a = require('node:assert');\n";
const NO_NAMES = '文書を1つ書き足すだけの計画';

// Tests run concurrently (`--max-concurrency`); the pool gives each its own repository.
let pool: ReturnType<typeof createRepoPool<DocsClaimRepo>>;
beforeAll(() => {
  const bad = { 't/bad.test.cjs': `${NODE_TEST}test('r', () => a.ok(false));\n` };
  pool = createRepoPool(2, () => makeDocsClaimRepo(bad));
}, 60000);
afterAll(() => pool.close());

// Includes the wait for a pooled repository when more than two tests run at once.
const LIMIT_MS = 240000;

function measure(
  files: Record<string, string>,
  planContent: string | null | undefined,
  acceptanceCriteria: string[] = [],
): Promise<MeasuredVerification> {
  return pool.use(async (repo) => {
    repo.add(files);
    const r = await runAutomatedVerification(repo.dir, { planContent, acceptanceCriteria });
    return job({ ok: r.ok, unverifiable: r.unverifiable, checks: r.checks });
  });
}

const find = (m: MeasuredVerification, name: string) => m.job?.checks?.find((c) => c.name === name);
const notRunClaim = claimBlock({ tests: { ran: false, failed: 0, passed: null } });
const ranClaim = (passed: number) => claimBlock({ tests: { ran: true, failed: 0, passed } });
const DOC = { 'docs/probe.md': '# Probe\n\nPlain prose.\n' };

describe('a documentation-only job, measured for real', () => {
  test.concurrent(
    'with no named test and passing docs checks the claim is accepted',
    async () => {
      const m = await measure(DOC, NO_NAMES);
      for (const name of ['docs-only', 'docs-no-named-tests', 'docs-style', 'docs-drift']) {
        expect(find(m, name)).toMatchObject({ ran: true, ok: true });
      }
      expect(find(m, 'test')).toMatchObject({ ran: false });
      expect(checkVerifyClaim(notRunClaim, m)).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);

      // Control: the same job without the docs proofs is what the old branch saw.
      const proofs = ['docs-only', 'docs-no-named-tests'];
      const checks = (m.job!.checks as NonNullable<MeasuredJob['checks']>).filter(
        (c) => !proofs.includes(c.name),
      );
      expect(checkVerifyClaim(notRunClaim, job({ checks }))).toMatchObject({
        code: 'tests-not-run',
      });
    },
    LIMIT_MS,
  );

  test.concurrent(
    'named-test-in-plan-must-run-and-reject-failure',
    async () => {
      const m = await measure(DOC, 't/bad.test.cjs を実行する');
      expect(find(m, 'test')).toMatchObject({ ran: true, ok: false });
      expect(find(m, 'docs-no-named-tests')).toBeUndefined();
      expect(checkVerifyClaim(notRunClaim, m).kind).toBe('rejected');
      expect(checkVerifyClaim(ranClaim(0), m)).toMatchObject({ code: 'job-not-ok' });
    },
    LIMIT_MS,
  );

  test.concurrent(
    'a test named only by a criterion is run too',
    async () => {
      const m = await measure(DOC, NO_NAMES, ['t/bad.test.cjs が通る']);
      expect(find(m, 'test')).toMatchObject({ ran: true, ok: false });
      expect(find(m, 'docs-no-named-tests')).toBeUndefined();
      expect(checkVerifyClaim(notRunClaim, m).kind).toBe('rejected');
    },
    LIMIT_MS,
  );

  test.concurrent(
    'a passing named test goes through the measured-test path',
    async () => {
      const m = await measure(DOC, 't/ok.test.cjs を実行する');
      expect(find(m, 'test')).toMatchObject({ ran: true, ok: true, passedCount: 2 });
      expect(find(m, 'docs-no-named-tests')).toBeUndefined();
      expect(checkVerifyClaim(ranClaim(2), m)).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);
      expect(checkVerifyClaim(notRunClaim, m).kind).toBe('rejected');
    },
    LIMIT_MS,
  );

  test.concurrent.each([
    ['missing', 't/nope.test.cjs を実行する'],
    ['unsafe', '`t/badあok.test.cjs` を実行する'],
  ])(
    'a %s named test gives no exemption',
    async (_label, plan) => {
      const m = await measure(DOC, plan);
      expect(find(m, 'docs-no-named-tests')).toBeUndefined();
      expect(find(m, 'test')).toMatchObject({ ran: false, ok: false });
      expect(checkVerifyClaim(notRunClaim, m).kind).toBe('rejected');
    },
    LIMIT_MS,
  );

  // 不在を確かめた指定（planConfirmedAbsent）が無い呼び出しは、計画未取得なら例外を使わない。
  // 指定がある場合は verify-claim.plan-absence.integration.test.ts で確かめる。
  test.concurrent.each([undefined, null, ''])(
    '計画未取得（%j）では文書検査が通ってもテスト実測を求める',
    async (plan) => {
      const m = await measure(DOC, plan, ['文書を更新する']);
      for (const name of ['docs-only', 'docs-style', 'docs-drift']) {
        expect(find(m, name)).toMatchObject({ ran: true, ok: true });
      }
      expect(find(m, 'test')).toMatchObject({ ran: false });
      expect(find(m, 'docs-no-named-tests')).toBeUndefined();
      expect(checkVerifyClaim(notRunClaim, m)).toMatchObject({ code: 'tests-not-run' });
    },
    LIMIT_MS,
  );

  test.concurrent.each([undefined, null, ''])(
    '計画未取得（%j）でも完了条件の成功テストを実測し通常経路で受理する',
    async (plan) => {
      const m = await measure(DOC, plan, ['t/ok.test.cjs が通る']);
      expect(find(m, 'docs-no-named-tests')).toBeUndefined();
      expect(find(m, 'test')).toMatchObject({ ran: true, ok: true, passedCount: 2 });
      expect(checkVerifyClaim(ranClaim(2), m)).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);
      expect(checkVerifyClaim(notRunClaim, m).kind).toBe('rejected');
    },
    LIMIT_MS,
  );

  test.concurrent.each([
    [undefined, 't/bad.test.cjs', true],
    [null, 't/bad.test.cjs', true],
    ['', 't/bad.test.cjs', true],
    [undefined, 't/nope.test.cjs', false],
    [null, 't/nope.test.cjs', false],
    ['', 't/nope.test.cjs', false],
  ])(
    '計画未取得（%j）でも完了条件の%sを文書検査で代替しない',
    async (plan, name, ran) => {
      const m = await measure(DOC, plan, [`${name} が通る`]);
      expect(find(m, 'docs-no-named-tests')).toBeUndefined();
      expect(find(m, 'test')).toMatchObject({ ran, ok: false });
      expect(checkVerifyClaim(notRunClaim, m)).toMatchObject({ code: 'job-not-ok' });
      expect(checkVerifyClaim(ranClaim(0), m)).toMatchObject({ code: 'job-not-ok' });
    },
    LIMIT_MS,
  );

  test.concurrent(
    'a plain .txt document is checked and accepted',
    async () => {
      const m = await measure({ 'docs/note.txt': 'Plain note.\n' }, NO_NAMES);
      expect(find(m, 'docs-style')).toMatchObject({ ran: true, ok: true });
      expect(checkVerifyClaim(notRunClaim, m)).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);
    },
    LIMIT_MS,
  );

  test.concurrent(
    'txt-style-violation-must-fail',
    async () => {
      const m = await measure({ 'docs/note.txt': 'done ✅\n' }, NO_NAMES);
      expect(find(m, 'docs-style')).toMatchObject({ ran: true, ok: false });
      expect(checkVerifyClaim(notRunClaim, m)).toMatchObject({ code: 'job-not-ok' });
    },
    LIMIT_MS,
  );

  test.concurrent(
    'one code file among documents keeps the test requirement',
    async () => {
      const m = await measure({ ...DOC, 'src/c.js': 'module.exports = 1;\n' }, NO_NAMES);
      expect(find(m, 'docs-only')).toBeUndefined();
      expect(find(m, 'docs-no-named-tests')).toBeUndefined();
      expect(checkVerifyClaim(notRunClaim, m).kind).toBe('rejected');
    },
    LIMIT_MS,
  );
});

describe('a project without the documentation checks, measured for real', () => {
  const RED_TEST = { 't/bad.test.cjs': `${NODE_TEST}test('r', () => a.ok(false));\n` };

  async function measureIn(
    docScripts: DocScripts,
    files: Record<string, string>,
    planContent: string = NO_NAMES,
    extraBase: Record<string, string> = {},
  ): Promise<MeasuredVerification> {
    const repo = makeDocsClaimRepo(extraBase, { docScripts });
    try {
      repo.add(files);
      const r = await runAutomatedVerification(repo.dir, { planContent, acceptanceCriteria: [] });
      return job({ ok: r.ok, unverifiable: r.unverifiable, checks: r.checks });
    } finally {
      repo.cleanup();
    }
  }

  test.concurrent(
    '文書だけの作業ツリーで不在を記録し一式を実行する',
    async () => {
      const m = await measureIn('none', DOC);
      expect(find(m, 'docs-style')).toMatchObject({ ran: false, noMeans: true });
      expect(find(m, 'docs-drift')).toMatchObject({ ran: false, noMeans: true });
      expect(find(m, 'test')).toMatchObject({ ran: true, ok: true, passedCount: 2 });
      // 文書検査の無いプロジェクトは一式の通過で受理する
      expect(checkVerifyClaim(ranClaim(2), m)).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);
      expect(checkVerifyClaim(notRunClaim, m).kind).toBe('rejected');
    },
    LIMIT_MS,
  );

  test.concurrent.each([
    ['style-only', 'docs-style', 'docs-drift'],
    ['drift-only', 'docs-drift', 'docs-style'],
  ] as const)(
    '%s runs the script it has and the whole suite',
    async (which, present, absent) => {
      const m = await measureIn(which, DOC);
      expect(find(m, present)).toMatchObject({ ran: true, ok: true });
      expect(find(m, present)).not.toHaveProperty('noMeans');
      expect(find(m, absent)).toMatchObject({ ran: false, noMeans: true });
      expect(find(m, 'test')).toMatchObject({ ran: true, passedCount: 2 });
      expect(checkVerifyClaim(ranClaim(2), m)).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);
    },
    LIMIT_MS,
  );

  test.concurrent(
    '不在でも解決できない名指しは失敗にする',
    async () => {
      const m = await measureIn('none', DOC, 't/nope.test.cjs を実行する');
      expect(find(m, 'test')).toMatchObject({ ran: false, ok: false });
      expect(checkVerifyClaim(ranClaim(2), m)).toMatchObject({ code: 'job-not-ok' });
    },
    LIMIT_MS,
  );

  test.concurrent(
    '名指しがあっても一式の赤いテストで差し戻す',
    async () => {
      const m = await measureIn('none', DOC, 't/ok.test.cjs を実行する', RED_TEST);
      expect(find(m, 'test')).toMatchObject({ ran: true, ok: false });
      expect(checkVerifyClaim(ranClaim(2), m)).toMatchObject({ code: 'job-not-ok' });
    },
    LIMIT_MS,
  );

  test.concurrent.each([
    ['コードを含む差分では判定しない', { ...DOC, 'src/c.js': 'module.exports = 1;\n' }],
    ['変更0件では一式を走らせない', {}],
  ] as Array<[string, Record<string, string>]>)(
    '%s',
    async (_label, files) => {
      const m = await measureIn('none', files);
      expect(m.job!.checks!.some((c) => c.noMeans)).toBe(false);
      expect(find(m, 'test')).toMatchObject({ ran: false });
    },
    LIMIT_MS,
  );
});
