/**
 * docs-only-files tests
 *
 * Truth table for the file-level "documentation only" judgement used by the
 * docs-only verification checks (task 1713).
 */
import { describe, expect, test } from 'bun:test';
import { DOC_EXTENSIONS, isDocFile, isDocsOnlyChange } from './docs-only-files';

describe('isDocsOnlyChange', () => {
  test.each([
    [['docs/research/verifier-provider-options.md']],
    [['README.md']],
    [['README']],
    [['LICENSE']],
    [['docs/a.mdx', 'docs/b.rst', 'docs/c.adoc']],
    [['docs\\win\\path.MD']],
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
    expect([...DOC_EXTENSIONS].sort()).toEqual(['.adoc', '.md', '.mdx', '.rst']);
    for (const ext of DOC_EXTENSIONS) expect(isDocFile(`x${ext}`)).toBe(true);
    for (const f of ['x.ts', 'x.json', 'x.yml', 'x.toml', 'x.lock', 'x.txt']) {
      expect(isDocFile(f)).toBe(false);
    }
  });
});
