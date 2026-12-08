/**
 * verify-claim.no-change.integration.test
 *
 * "No change needed" measured for real (task 1781): a throw-away git
 * repository, runAutomatedVerification with a real plan text, and its checks
 * handed to checkVerifyClaim. No check is hand-built here, so a broken wiring
 * between the job and the claim shows up.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkVerifyClaim, type MeasuredJob, type MeasuredVerification } from './verify-claim';
import { validateVerify } from './phase-output-validator';
import {
  claimBlock,
  job,
  report,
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

const FENCE = '```';
const declaration = (body: string) => `${FENCE}json:plan-declaration\n${body}\n${FENCE}\n`;
const section = (body: string) => `## 変更予定ファイル\n\n${body}\n\n`;
const ZERO_PLAN = section('なし（修正不要）') + declaration('{"version":1,"files":[]}');
const PROOFS = ['no-change', 'no-change-no-named-tests'];
const NODE_TEST = "const { test } = require('node:test');\n";

function makeRepo(): CatalogRepo {
  return makeCatalogRepo(
    {
      'package.json': '{"name":"f","private":true}\n',
      'src/a.js': 'module.exports = 1;\n',
      't/ok.test.cjs': `${NODE_TEST}test('a', () => {});\n`,
    },
    { withScripts: false },
  );
}

let cleanRepo: CatalogRepo;
beforeAll(() => {
  cleanRepo = makeRepo();
}, 60000);
afterAll(() => cleanRepo?.cleanup());

async function measure(
  planContent: string | null | undefined,
  arrange?: (r: CatalogRepo) => void,
  acceptanceCriteria: string[] = [],
): Promise<MeasuredVerification> {
  const repo = arrange ? makeRepo() : cleanRepo;
  try {
    arrange?.(repo);
    const r = await runAutomatedVerification(repo.dir, {
      planContent,
      planConfirmedAbsent: planContent === undefined,
      acceptanceCriteria,
    });
    return job({ ok: r.ok, unverifiable: r.unverifiable, checks: r.checks });
  } finally {
    if (arrange) repo.cleanup();
  }
}

const names = (m: MeasuredVerification) => m.job!.checks!.map((c) => c.name as string);
const notRunClaim = claimBlock({ tests: { ran: false, failed: 0, passed: null } });

/** The job must carry no proof and the not-run success claim must be refused. */
function expectTestsRequired(m: MeasuredVerification) {
  for (const proof of PROOFS) expect(names(m)).not.toContain(proof);
  expect(checkVerifyClaim(notRunClaim, m)).toMatchObject({
    kind: 'rejected',
    code: 'tests-not-run',
  });
}

/** Commit on a work branch, so the change is visible only against the fork point. */
function commitOnBranch(r: CatalogRepo) {
  r.git('checkout', '-q', '-b', 'work');
  r.write('src/a.js', 'module.exports = 2;\n');
  r.commit('change');
}

describe('a "no change needed" job, measured for real', () => {
  test.each([
    ['a fenced empty declaration', ZERO_PLAN],
    ['a section with no path and no fence', section('なし')],
  ])(
    'row 1: %s and an empty diff accepts the claim',
    async (_label, plan) => {
      const m = await measure(plan);
      expect(checkVerifyClaim(notRunClaim, m)).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);
      for (const proof of PROOFS) {
        expect(m.job?.checks?.find((c) => c.name === proof)).toMatchObject({ ran: true, ok: true });
      }

      // Control: the same job without the proofs is what the old branch saw.
      const checks = (m.job!.checks as NonNullable<MeasuredJob['checks']>).filter(
        (c) => !PROOFS.includes(c.name),
      );
      expect(checkVerifyClaim(notRunClaim, job({ checks }))).toMatchObject({
        code: 'tests-not-run',
      });
    },
    60000,
  );

  test('accepts a verified no-change report through validateVerify', async () => {
    const m = await measure(ZERO_PLAN);
    const content = report(notRunClaim, '| テスト | 未実行 | 計画・実差分とも0件 |').replace(
      '✅ 検証成功。全テスト通過。',
      '✅ 検証成功（修正不要）\n\n## 結論: 修正不要\n証拠から計画と実差分がともに0件と確認した。',
    );
    const result = validateVerify(content, ZERO_PLAN, m);
    expect(result.ok).toBe(true);
  }, 60000);

  test.each<[string, (r: CatalogRepo) => void]>([
    ['an untracked file', (r) => r.write('src/new.js', 'module.exports = 3;\n')],
    ['a deletion only', (r) => r.git('rm', '-q', 'src/a.js')],
    ['a committed change', commitOnBranch],
  ])(
    'row 2: a zero plan with %s keeps the test requirement',
    async (_label, arrange) => {
      const m = await measure(ZERO_PLAN, arrange);
      for (const proof of PROOFS) expect(names(m)).not.toContain(proof);
      expect(checkVerifyClaim(notRunClaim, m).kind).toBe('rejected');
    },
    60000,
  );

  test.each([
    ['a declared file', section('`src/a.js`') + declaration('{"version":1,"files":["src/a.js"]}')],
    [
      'an empty fence but a path in the section',
      section('`src/a.js`') + declaration('{"version":1,"files":[]}'),
    ],
  ])(
    'row 3: a plan with %s and an empty diff keeps the test requirement',
    async (_label, plan) => {
      expectTestsRequired(await measure(plan));
    },
    60000,
  );

  test.each([
    ['broken fence JSON', section('なし') + declaration('{"version":1,"files":[')],
    ['non-array files', section('なし') + declaration('{"version":1,"files":"none"}')],
    ['no plan', undefined],
  ])(
    'row 4: an unreadable plan (%s) keeps the test requirement',
    async (_label, plan) => {
      expectTestsRequired(await measure(plan));
    },
    60000,
  );

  test('row 5a: an unresolvable diff base is not an empty diff', async () => {
    const m = await measure(ZERO_PLAN, (r) => {
      r.git('branch', '-m', 'trunk');
      r.write('src/a.js', 'module.exports = 2;\n');
      r.commit('change');
    });
    for (const proof of PROOFS) expect(names(m)).not.toContain(proof);
    expect(checkVerifyClaim(notRunClaim, m).kind).toBe('rejected');
  }, 60000);

  test('row 5b: a failing git is not an empty diff', async () => {
    const m = await measure(ZERO_PLAN, (r) =>
      writeFileSync(join(r.dir, '.git', 'index'), 'not an index'),
    );
    for (const proof of PROOFS) expect(names(m)).not.toContain(proof);
    // Other checks may fail on a broken repository too, so the code is not pinned.
    expect(checkVerifyClaim(notRunClaim, m).kind).toBe('rejected');
  }, 60000);

  test.each<[string, string, string[]]>([
    ['in the plan', `${ZERO_PLAN}\n## 検証\n\nt/ok.test.cjs が通る`, []],
    ['in a criterion', ZERO_PLAN, ['t/ok.test.cjs が通る']],
  ])(
    'row 6: a test named %s gives no exemption',
    async (_label, plan, criteria) => {
      const m = await measure(plan, undefined, criteria);
      expect(names(m)).toContain('no-change');
      expect(names(m)).not.toContain('no-change-no-named-tests');
      expect(checkVerifyClaim(notRunClaim, m).kind).toBe('rejected');
    },
    60000,
  );
});
