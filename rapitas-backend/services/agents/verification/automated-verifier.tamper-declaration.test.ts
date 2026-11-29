/**
 * automated-verifier — the tamper check reads the plan declaration (task 1601)
 *
 * Runs the real verifier on a temporary repository: a protected file named only
 * in the plan's prose must fail `tamper`, one listed in the declaration passes.
 */
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test';
import { runAutomatedVerification } from './automated-verifier';
import { makeCatalogRepo, type CatalogRepo } from './check-catalog/catalog-repo.fixture';

setDefaultTimeout(120_000);

let repo: CatalogRepo | null = null;
afterEach(() => {
  repo?.cleanup();
  repo = null;
});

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
  repo = makeCatalogRepo();
  repo.write('.husky/pre-commit', 'echo changed\n');
  const result = await runAutomatedVerification(repo.dir, { planContent: plan(declared) });
  return result.checks.find((c) => c.name === 'tamper');
}

test('a protected file named only in the prose fails tamper', async () => {
  expect((await tamperFor('src/foo.ts'))?.ok).toBe(false);
});

test('a protected file listed in the declaration passes tamper', async () => {
  expect((await tamperFor('.husky/pre-commit'))?.ok).toBe(true);
});
