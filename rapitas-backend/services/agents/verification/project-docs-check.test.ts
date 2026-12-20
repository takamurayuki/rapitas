/**
 * project-docs-check.test
 *
 * A documentation-only change in a project that has no rapitas docs scripts but
 * declares its own docs check: that check is really run and judges the change.
 * Real git repositories and real npm processes.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { makeCatalogRepo, type CatalogRepo } from './check-catalog/catalog-repo.fixture';
import { docsEvidence } from './existing-test-suite';
import { findProjectDocsScript } from './project-docs-check';
import type { VerificationCheck } from './verification-check-types';

const LIMIT_MS = 120_000;
const DOCS = ['docs/a.md'];
const CHECK = 'scripts/check-links.mjs';
/** Fails when docs/a.md holds the word BROKEN, like a link checker would. */
const CHECK_BODY = `import { readFileSync } from 'node:fs';
const bad = readFileSync('docs/a.md', 'utf8').includes('BROKEN');
console.log(bad ? 'broken link in docs/a.md' : 'links ok');
process.exit(bad ? 1 : 0);
`;
/** A test no scoped command can run (bun:test, no test script), as in the task that exposed this. */
const UNRUNNABLE = "import { test } from 'bun:test';\ntest('x', () => {});\n";

const skipped = (name: 'docs-style' | 'docs-drift'): VerificationCheck => ({
  name,
  ran: false,
  ok: true,
  errorCount: 0,
  details: 'script not present (skipped)',
});

const repos: CatalogRepo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
});

function repoWith(scripts: Record<string, string>, doc = 'text\n'): CatalogRepo {
  const repo = makeCatalogRepo(
    {
      'package.json': `${JSON.stringify({ name: 'f', private: true, scripts })}\n`,
      [CHECK]: CHECK_BODY,
      'sub/package.json': '{"name":"s","private":true}\n',
      'sub/x.test.ts': UNRUNNABLE,
    },
    { withScripts: false },
  );
  repos.push(repo);
  repo.write('docs/a.md', doc);
  return repo;
}

const evidence = async (scripts: Record<string, string>, doc?: string) => {
  const docs = await docsEvidence(repoWith(scripts, doc).dir, DOCS);
  const checks = docs.mark([skipped('docs-style'), skipped('docs-drift')]);
  return { docs, checks };
};

describe('a project that declares its own docs check', () => {
  test(
    'the check runs and its pass stands for both absent checks, without the test suite',
    async () => {
      const { docs, checks } = await evidence({ 'check:docs': `node ${CHECK}` });
      for (const c of checks) {
        expect(c).toMatchObject({ ran: true, ok: true, errorCount: 0 });
        expect(c).not.toHaveProperty('noMeans');
        expect(c.details).toContain('npm run check:docs');
      }
      expect(docs.project).toBe('named');
      expect((await docs.runTests([]))?.ran ?? false).toBe(false);
      expect((await docs.runTests([]))?.ok ?? true).toBe(true);
    },
    LIMIT_MS,
  );

  test(
    'a failing check fails the job and shows its output',
    async () => {
      const { checks } = await evidence({ 'check:docs': `node ${CHECK}` }, 'BROKEN\n');
      for (const c of checks) {
        expect(c).toMatchObject({ ran: true, ok: false, errorCount: 1 });
        expect(c.details).toContain('broken link in docs/a.md');
      }
    },
    LIMIT_MS,
  );

  test(
    'a check that already ran is left as it is',
    async () => {
      const docs = await docsEvidence(repoWith({ 'check:docs': `node ${CHECK}` }).dir, DOCS);
      const ran = { ...skipped('docs-drift'), ran: true, details: 'own result' };
      expect(docs.mark([ran])[0]).toEqual(ran);
    },
    LIMIT_MS,
  );
});

describe('a project without a docs check keeps the suite requirement', () => {
  test.each([
    ['no scripts at all', {}],
    ['only unrelated scripts', { test: 'node x.js', 'docs:html': 'node build.mjs' }],
    ['an empty docs script', { 'check:docs': '  ' }],
  ] as Array<[string, Record<string, string>]>)(
    '%s',
    async (_label, scripts) => {
      const { docs, checks } = await evidence(scripts);
      expect(docs.project).toBe('suite');
      expect(checks[0]).toHaveProperty('noMeans', true);
      expect(await docs.runTests([])).toMatchObject({ ran: false, ok: false });
    },
    LIMIT_MS,
  );

  test('an unreadable package.json declares no check', () => {
    const repo = repoWith({});
    repo.write('package.json', '{broken');
    expect(findProjectDocsScript(repo.dir)).toBeNull();
  });
});
