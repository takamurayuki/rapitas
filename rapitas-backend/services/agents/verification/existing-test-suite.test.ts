/**
 * existing-test-suite.test
 *
 * For a documentation-only change in a project that lacks a docs check script:
 * which scripts count as absent, and how the whole existing test suite is
 * collected and run. Real git repositories and real test processes.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeCatalogRepo, type CatalogRepo } from './check-catalog/catalog-repo.fixture';
import { chunkByLength, docsEvidence } from './existing-test-suite';
import { getAllChangedFiles } from './verifier-changed-files';
import type { VerificationCheck } from './verification-check-types';

const LIMIT_MS = 120_000;
const HEAD = "const { test } = require('node:test');\nconst a = require('node:assert');\n";
const PASS = `${HEAD}test('p', () => a.ok(true));\n`;
const RED = `${HEAD}test('r', () => a.ok(false));\n`;
const PKG = { 'package.json': '{"name":"f","private":true}\n' };
const STYLE = 'scripts/docs/check-docs-style.cjs';
const DRIFT = 'scripts/docs/check-docs-drift.cjs';
const DOCS = ['docs/a.md'];
// NOTE: split on purpose. The literal import text would make the gate read THIS file as a
// Playwright spec and silently leave it out of the run (related-tests.ts).
const PLAYWRIGHT_SPEC = `import { test } from '@playwright${'/'}test';\n`;

const repos: CatalogRepo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
});

function repoWith(files: Record<string, string>): CatalogRepo {
  const repo = makeCatalogRepo({ ...PKG, ...files }, { withScripts: false });
  repos.push(repo);
  repo.write('docs/a.md', 'text\n');
  return repo;
}

async function runSuite(
  files: Record<string, string>,
  texts: string[] = [],
  opts: { chunkLimit?: number } = {},
): Promise<VerificationCheck | null> {
  const repo = repoWith(files);
  const docs = await docsEvidence(repo.dir, DOCS, undefined, opts);
  return docs.runTests(texts);
}

const style: VerificationCheck = {
  name: 'docs-style',
  ran: false,
  ok: true,
  errorCount: 0,
  details: '',
};

describe('which documentation checks have no means to run', () => {
  test('both scripts missing are marked, only on checks that did not run', async () => {
    const docs = await docsEvidence(repoWith({}).dir, DOCS);
    expect(docs.project).toBe('suite');
    const marked = docs.mark([style, { ...style, name: 'docs-drift', ran: true }]);
    expect(marked[0]).toHaveProperty('noMeans', true);
    expect(marked[1]).not.toHaveProperty('noMeans');
  });

  test('読み込み失敗は不在にしない', async () => {
    const docs = await docsEvidence(repoWith({ [STYLE]: '', [DRIFT]: '' }).dir, DOCS);
    expect(docs.project).toBe('named');
    expect(docs.mark([style])[0]).not.toHaveProperty('noMeans');
  });

  test('基点を読めなければ不在にしない', async () => {
    // Not a git repository: the script is missing on disk and `git ls-tree` fails.
    const dir = mkdtempSync(join(tmpdir(), 'rapitas-nogit-'));
    try {
      const docs = await docsEvidence(dir, DOCS);
      expect(docs.project).toBe('named');
      expect(docs.mark([style])[0]).not.toHaveProperty('noMeans');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('基点にあるスクリプトは不在にしない', async () => {
    const repo = repoWith({ [STYLE]: 'module.exports = {};\n', [DRIFT]: 'x\n' });
    repo.git('mv', STYLE, 'docs/moved.md');
    const changed = await getAllChangedFiles(repo.dir);
    expect(changed).not.toContain(STYLE);
    const docs = await docsEvidence(repo.dir, changed);
    expect(docs.project).toBe('named');
  });

  test.each([
    ['コードを含む差分では判定しない', ['docs/a.md', 'src/c.js']],
    ['変更0件では不在判定をしない', []],
  ] as Array<[string, string[]]>)('%s', async (_label, changed) => {
    const docs = await docsEvidence(repoWith({}).dir, changed);
    expect(docs.project).toBe('named');
    expect(docs.mark([style])[0]).not.toHaveProperty('noMeans');
  });
});

describe('the existing test suite', () => {
  const refused = async (files: Record<string, string>, words: string) => {
    const check = await runSuite(files);
    expect(check).toMatchObject({ name: 'test', ran: false, ok: false });
    expect(check!.details).toContain('このプロジェクトには文書の検査が無いので');
    expect(check!.details).toContain(words);
  };

  test(
    'runs every test file that matches the naming rule',
    async () => {
      const check = await runSuite({ 't/a.test.cjs': PASS, 'u/b.test.cjs': PASS });
      expect(check).toMatchObject({ ran: true, ok: true, passedCount: 2 });
    },
    LIMIT_MS,
  );

  test(
    'a red test fails the check without triage',
    async () => {
      const check = await runSuite({ 't/a.test.cjs': PASS, 't/r.test.cjs': RED });
      expect(check).toMatchObject({ ran: true, ok: false });
      expect(check!.details).toContain('このプロジェクトには文書の検査が無いので');
    },
    LIMIT_MS,
  );

  test('テストが0件なら差し戻す', () => refused({}, '1件も無い'), LIMIT_MS);

  test(
    'Playwrightのspecだけなら差し戻す',
    () => refused({ 'e2e/a.spec.ts': PLAYWRIGHT_SPEC }, '1件も無い'),
    LIMIT_MS,
  );

  test(
    '通過0件は受理しない',
    async () => {
      const check = await runSuite({ 't/s.test.cjs': `${HEAD}test.skip('s', () => {});\n` });
      expect(check!.ok).toBe(false);
    },
    LIMIT_MS,
  );

  test('安全でないパスのテストは失敗にする', () => refused({ 't/a$b.test.cjs': PASS }, 'a$b'));

  test(
    '下位パッケージにtestスクリプトが無ければ失敗する',
    () =>
      refused(
        {
          't/a.test.cjs': PASS,
          'sub/package.json': '{"name":"s","private":true}\n',
          'sub/x.test.ts': "import { test } from 'bun:test';\ntest('x', () => {});\n",
        },
        'sub/x.test.ts',
      ),
    LIMIT_MS,
  );

  test('一覧を読めなければ失敗にする', async () => {
    const repo = repoWith({ 't/a.test.cjs': PASS });
    const docs = await docsEvidence(repo.dir, DOCS);
    mkdirSync(join(repo.dir, '.git'), { recursive: true });
    rmSync(join(repo.dir, '.git', 'index'), { force: true });
    writeFileSync(join(repo.dir, '.git', 'index'), 'broken');
    const check = await docs.runTests([]);
    expect(check).toMatchObject({ ran: false, ok: false });
    expect(check!.details).toContain('一覧を読めない');
  });

  test(
    '長いファイル一覧は分割して件数を合算する',
    async () => {
      const files = { 't/a.test.cjs': PASS, 't/b.test.cjs': PASS, 't/c.test.cjs': PASS };
      const check = await runSuite(files, [], { chunkLimit: 1 });
      expect(check).toMatchObject({ ran: true, ok: true, passedCount: 3 });
      // Each path costs its length plus two quotes and a space: the first two fill 6000.
      const long = ['a'.repeat(2997), 'b'.repeat(2997), 'c'];
      expect(chunkByLength(long, 6000)).toEqual([[long[0]!, long[1]!], ['c']]);
    },
    LIMIT_MS,
  );
});
