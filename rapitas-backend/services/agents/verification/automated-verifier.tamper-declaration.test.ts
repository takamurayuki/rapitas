/**
 * automated-verifier — the tamper check reads the plan declaration (task 1601)
 *
 * Runs the real verifier on a temporary repository: a protected file named only
 * in the plan's prose must fail `tamper`, one listed in the declaration passes.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { runAutomatedVerification } from './automated-verifier';
import { makeCatalogRepo, type CatalogRepo } from './check-catalog/catalog-repo.fixture';

const RUN_TIMEOUT_MS = 120_000;

let repo: CatalogRepo | null = null;
beforeAll(() => {
  repo = makeCatalogRepo();
  repo.write('.husky/pre-commit', 'echo changed\n');
}, 60_000);
afterAll(() => repo?.cleanup());

// NOTE: The prose names the parent directory because parsePlanFiles drops the
// extensionless `.husky/pre-commit`; `.husky/` is the form that used to pass.
const plan = (declared: string) =>
  [
    '## 変更予定ファイル',
    '',
    '- `.husky/` は変更しません',
    '',
    '```json:plan-declaration',
    JSON.stringify({ version: 1, files: [declared] }),
    '```',
  ].join('\n');

async function tamperFor(declared: string) {
  const result = await runAutomatedVerification(repo!.dir, { planContent: plan(declared) });
  return result.checks.find((c) => c.name === 'tamper');
}

test(
  '検証本体が宣言に無い保護ファイルを落とす',
  async () => {
    expect((await tamperFor('src/foo.ts'))?.ok).toBe(false);
  },
  RUN_TIMEOUT_MS,
);

test(
  'a protected file listed in the declaration passes tamper',
  async () => {
    expect((await tamperFor('.husky/pre-commit'))?.ok).toBe(true);
  },
  RUN_TIMEOUT_MS,
);
