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
import {
  docsNoNamedTestsCheck,
  docsOnlyCheck,
  docsStyleCheck,
  namedTestMentions,
} from './docs-checks';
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

describe('namedTestMentions', () => {
  test.each([undefined, null, ''])('計画未取得（%j）では完了条件だけで免除しない', (plan) => {
    for (const criteria of [undefined, [], ['書く'], ['t/ok.test.cjs が通る']]) {
      const names = namedTestMentions(plan, criteria);
      expect(names).toBeNull();
      expect(docsNoNamedTestsCheck(['docs/a.md'], names)).toBeNull();
    }
  });

  test.each([undefined, null])('計画が無いと確認済み（%j）は完了条件だけを走査する', (plan) => {
    expect(namedTestMentions(plan, undefined, true)).toEqual([]);
    expect(namedTestMentions(plan, [], true)).toEqual([]);
    expect(namedTestMentions(plan, ['書く'], true)).toEqual([]);
    expect(namedTestMentions(plan, ['t/ok.test.cjs が通る'], true)).toEqual(['t/ok.test.cjs']);
    expect(namedTestMentions(plan, ['`t/badあok.test.cjs`'], true)).toHaveLength(1);
  });

  test('空の計画行は不在の指定があっても確かめられない扱い', () => {
    expect(namedTestMentions('', ['書く'], true)).toBeNull();
  });

  test('不在の指定は取得できた計画の走査を変えない', () => {
    expect(namedTestMentions('t/a.test.ts', [], true)).toEqual(['t/a.test.ts']);
  });

  test('is empty when the obtained plan and criteria name no test', () => {
    expect(namedTestMentions('文書を書く', undefined)).toEqual([]);
  });

  test('collects names from the plan and the criteria, unsafe ones included', () => {
    expect(namedTestMentions('t/a.test.ts', ['t/b.test.ts が通る'])).toEqual([
      't/a.test.ts',
      't/b.test.ts',
    ]);
    expect(namedTestMentions('`t/badあok.test.cjs`', [])).toHaveLength(1);
  });
});

describe('docsNoNamedTestsCheck', () => {
  test('marks a documentation-only change that names no test', () => {
    expect(docsNoNamedTestsCheck(['docs/a.md'], [])).toMatchObject({
      name: 'docs-no-named-tests',
      ran: true,
      ok: true,
    });
  });

  test.each([
    ['a named test', ['docs/a.md'], ['t/a.test.ts']],
    ['unknown names', ['docs/a.md'], null],
    ['a code file', ['docs/a.md', 'x.ts'], []],
    ['an empty change', [], []],
  ] as Array<[string, string[], string[] | null]>)('is absent for %s', (_label, files, names) => {
    expect(docsNoNamedTestsCheck(files, names)).toBeNull();
  });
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

  test.each(['docs/a.txt', 'docs/a.rst', 'README'])('the rules read %s too', async (file) => {
    repo = repoWithStyle();
    repo.write(file, `x ${CHECK_MARK}\n`);
    const check = await docsStyleCheck(repo.dir, [file]);
    expect(check).toMatchObject({ ran: true, ok: false, failureFiles: [file] });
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
  test('a docs-only change that names no test appends the three docs checks', async () => {
    repo = repoWithStyle();
    repo.write('docs/new.md', 'fine\n');
    const checks = await runCatalogChecks(repo.dir, ['docs/new.md'], undefined, []);
    expect(checks.map((c) => c.name)).toEqual([
      'import-graph',
      'docs-drift',
      'todos',
      'secret',
      'attribution',
      'docs-only',
      'docs-no-named-tests',
      'docs-style',
    ]);
  });

  test('without the named-test information there is no exemption proof', async () => {
    repo = repoWithStyle();
    repo.write('docs/new.md', 'fine\n');
    const checks = await runCatalogChecks(repo.dir, ['docs/new.md']);
    expect(checks.map((c) => c.name)).not.toContain('docs-no-named-tests');
  });

  test('a change that includes code and markdown adds docs-style to the five checks', async () => {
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
      'docs-style',
    ]);
  });
});
