/**
 * docs-only-files tests
 *
 * Truth table for the file-level "documentation only" judgement used by the
 * docs-only verification checks (task 1713).
 */
import { describe, expect, test } from 'bun:test';
import { DOC_EXTENSIONS, isDocFile, isDocsOnlyChange } from './docs-only-files';
import { looksLikeTrivialTask } from './verifier-task-gates';

describe('isDocsOnlyChange', () => {
  test.each([
    [['docs/research/verifier-provider-options.md']],
    [['README.md']],
    [['README']],
    [['LICENSE']],
    [['docs/a.mdx', 'docs/b.rst', 'docs/c.adoc']],
    [['docs\\win\\path.MD']],
    [['docs/note.txt', 'README.txt', 'LICENSE-MIT', 'README.ja', 'CHANGELOG.TXT']],
  ])('true for documentation only: %j', (files) => {
    expect(isDocsOnlyChange(files)).toBe(true);
  });

  test.each([
    [[]],
    [['docs/a.md', 'rapitas-backend/x.ts']],
    [['rapitas-backend/x.ts']],
    [['package.json']],
    [['docs/data.json']],
    [['bun.lock']],
    [['pnpm-lock.yaml']],
    [['requirements.txt']],
    [['rapitas/requirements-dev.TXT']],
    [['constraints.txt']],
    [['requirements\\base.txt']],
    [['deps/constraints/py312.txt']],
    [['native/CMakeLists.txt']],
    [['README.py']],
    [['docs/tool.ts']],
    [['docs/settings.json']],
    [['config.yml']],
    [['Makefile']],
    [['README.ts']],
    [['docs/a.md', 'scripts/docs/check-docs-style.cjs']],
    [['docs/a.md', '']],
  ])('false for empty, code, config or mixed: %j', (files) => {
    expect(isDocsOnlyChange(files)).toBe(false);
  });
});

describe('document table vs the trivial-task exemption vocabulary', () => {
  test('only documentation formats are listed (never config, lockfile or source)', () => {
    // looksLikeTrivialTask exempts docs/README/comments/config/deps; config and deps
    // cannot be told apart from code by name, so the file table keeps to docs.
    expect([...DOC_EXTENSIONS].sort()).toEqual(['.adoc', '.md', '.mdx', '.rst', '.txt']);
    for (const ext of DOC_EXTENSIONS) expect(isDocFile(`x${ext}`)).toBe(true);
    for (const f of ['x.ts', 'x.json', 'x.yml', 'x.toml', 'x.lock', 'requirements.txt']) {
      expect(isDocFile(f)).toBe(false);
    }
  });
});

describe('relation to the trivial-task exemption (looksLikeTrivialTask)', () => {
  // The text judgement exempts more than the file table does: the docs-only
  // exception is a strict subset of it and never widens it.
  test.each([
    ['READMEの修正', 'README.md', true],
    ['ドキュメントのみ', 'docs/note.txt', true],
    ['コメントのみ', 'src/a.ts', false],
    ['設定値のみ変更', 'config.yml', false],
    ['dependency bump', 'package.json', false],
  ])('%s is exempt by text; %s is documentation: %p', (text, file, isDoc) => {
    expect(looksLikeTrivialTask(text)).toBe(true);
    expect(isDocsOnlyChange([file])).toBe(isDoc);
  });
});
