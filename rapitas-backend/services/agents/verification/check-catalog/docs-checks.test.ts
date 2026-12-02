/**
 * docs-checks tests (task 1713)
 *
 * docs-only is the job's mark that every changed file is documentation;
 * docs-style runs the repo's check-docs-style rules over the changed docs.
 * The failure paths matter most: a check that did not run must say so
 * (ran=false) instead of passing.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCatalogChecks } from './catalog-checks';
import { docsOnlyCheck, docsStyleCheck } from './docs-checks';
import { makeCatalogRepo, type CatalogRepo } from './catalog-repo.fixture';

const REPO = join(import.meta.dir, '..', '..', '..', '..', '..');
const STYLE_SCRIPT = 'scripts/docs/check-docs-style.cjs';
const IGNORE = 'scripts/docs/docs-style-ignore.json';
const CHECK_MARK = '✅';

let repo: CatalogRepo | null = null;
afterEach(() => {
  repo?.cleanup();
  repo = null;
});

/** A repo holding the real docs-style script and an empty exception list. */
function repoWithStyle(base: Record<string, string> = {}): CatalogRepo {
  const r = makeCatalogRepo({
    [STYLE_SCRIPT]: readFileSync(join(REPO, STYLE_SCRIPT), 'utf8'),
    [IGNORE]: '{"exceptions":[]}\n',
    ...base,
  });
  return r;
}

describe('docsOnlyCheck', () => {
  test('marks a documentation-only change', () => {
    expect(docsOnlyCheck(['docs/a.md'])).toMatchObject({
      name: 'docs-only',
      ran: true,
      ok: true,
      errorCount: 0,
    });
  });

  test.each([[[]], [['docs/a.md', 'x.ts']], [['package.json']]])(
    'is absent (null) for %j',
    (files) => {
      expect(docsOnlyCheck(files)).toBeNull();
    },
  );
});

describe('docsStyleCheck', () => {
  test('reports ran=false when the script is not in the repo', async () => {
    repo = makeCatalogRepo();
    const check = await docsStyleCheck(repo.dir, ['docs/a.md']);
    expect(check).toMatchObject({ name: 'docs-style', ran: false });
  });

  test('reports ran=false when the exception list is unreadable', async () => {
    repo = makeCatalogRepo({ [STYLE_SCRIPT]: readFileSync(join(REPO, STYLE_SCRIPT), 'utf8') });
    repo.write('docs/a.md', 'plain\n');
    const check = await docsStyleCheck(repo.dir, ['docs/a.md']);
    expect(check.ran).toBe(false);
  });

  test('a clean new (untracked) doc passes and is counted as run', async () => {
    repo = repoWithStyle();
    repo.write('docs/new.md', '# Title\n\nPlain prose.\n');
    const check = await docsStyleCheck(repo.dir, ['docs/new.md']);
    expect(check).toMatchObject({ ran: true, ok: true, errorCount: 0 });
  });

  test('an emoji in a new untracked doc fails and names the file', async () => {
    repo = repoWithStyle();
    repo.write('docs/new.md', `Status ${CHECK_MARK} done\n`);
    const check = await docsStyleCheck(repo.dir, ['docs/new.md']);
    expect(check.ok).toBe(false);
    expect(check.errorCount).toBe(1);
    expect(check.failureFiles).toEqual(['docs/new.md']);
    expect(check.details).toContain('docs/new.md:1');
  });

  test('a box-drawing diagram fails', async () => {
    repo = repoWithStyle();
    repo.write('docs/d.md', '┌─┐\n');
    expect((await docsStyleCheck(repo.dir, ['docs/d.md'])).ok).toBe(false);
  });

  test('debt in an untouched doc does not fail the diff', async () => {
    repo = repoWithStyle({ 'docs/old.md': `old ${CHECK_MARK}\n` });
    repo.write('docs/new.md', 'fine\n');
    const check = await docsStyleCheck(repo.dir, ['docs/new.md']);
    expect(check).toMatchObject({ ran: true, ok: true });
  });

  test('docs/archive is exempt, as in the CI script', async () => {
    repo = repoWithStyle();
    repo.write('docs/archive/a.md', `old ${CHECK_MARK}\n`);
    expect((await docsStyleCheck(repo.dir, ['docs/archive/a.md'])).ok).toBe(true);
  });

  test('a change with no markdown still reports ran=true (nothing to violate)', async () => {
    repo = repoWithStyle();
    repo.write('docs/a.rst', `x ${CHECK_MARK}\n`);
    expect(await docsStyleCheck(repo.dir, ['docs/a.rst'])).toMatchObject({ ran: true, ok: true });
  });

  test('an unreadable doc reports ran=false instead of throwing', async () => {
    repo = repoWithStyle();
    repo.write('docs/dir.md/inner.txt', 'a directory named like a doc\n');
    const check = await docsStyleCheck(repo.dir, ['docs/dir.md']);
    expect(check).toMatchObject({ name: 'docs-style', ran: false });
  });

  test('a deleted doc is skipped without throwing', async () => {
    repo = repoWithStyle();
    expect(await docsStyleCheck(repo.dir, ['docs/gone.md'])).toMatchObject({ ran: true, ok: true });
  });
});

describe('runCatalogChecks wiring', () => {
  test('a docs-only change appends docs-only and docs-style', async () => {
    repo = repoWithStyle();
    repo.write('docs/new.md', 'fine\n');
    const checks = await runCatalogChecks(repo.dir, ['docs/new.md']);
    expect(checks.map((c) => c.name)).toEqual([
      'import-graph',
      'docs-drift',
      'todos',
      'secret',
      'attribution',
      'docs-only',
      'docs-style',
    ]);
  });

  test('a change that includes code keeps the original five checks', async () => {
    repo = repoWithStyle();
    repo.write('docs/new.md', 'fine\n');
    repo.write('rapitas-backend/c.ts', 'export const c = 1;\n');
    const checks = await runCatalogChecks(repo.dir, ['docs/new.md', 'rapitas-backend/c.ts']);
    expect(checks.map((c) => c.name)).toEqual([
      'import-graph',
      'docs-drift',
      'todos',
      'secret',
      'attribution',
    ]);
  });
});
