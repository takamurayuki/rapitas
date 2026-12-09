/**
 * docs-style on a mixed change (task 1876)
 *
 * A change that carries code AND markdown must still get CI's "Docs follow the
 * style rules" before the PR, not only a documentation-only change. Also pins
 * that the in-process verdict equals the CLI's for the same documents.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCatalogChecks } from './catalog-checks';
import { styleCheckedDocs } from './docs-checks';
import { makeCatalogRepo, type CatalogRepo } from './catalog-repo.fixture';
import { CHECK_CATALOG } from './catalog';
import { attachFailureHints } from './failure-hints';

const REPO = join(import.meta.dir, '..', '..', '..', '..', '..');
const STYLE_SCRIPT = 'scripts/docs/check-docs-style.cjs';
const IGNORE = 'scripts/docs/docs-style-ignore.json';
// Built at run time so this file holds no emoji that the repo's own style check could flag.
const MARK = String.fromCodePoint(0x2705);
const BAD_MD = `# Title\n\nStatus ${MARK} done\n`;
const GOOD_MD = '# Title\n\nStatus: done\n';

let repo: CatalogRepo | null = null;
afterEach(() => {
  repo?.cleanup();
  repo = null;
});

function makeRepo(): CatalogRepo {
  return makeCatalogRepo({
    [STYLE_SCRIPT]: readFileSync(join(REPO, STYLE_SCRIPT), 'utf8'),
    [IGNORE]: '{"exceptions":[]}\n',
  });
}

const styleOf = (checks: Array<{ name: string }>) =>
  checks.filter((c) => c.name === 'docs-style') as Array<{
    name: string;
    ran: boolean;
    ok: boolean;
    details: string;
    failureFiles?: string[];
  }>;

describe('docs-style in a mixed change', () => {
  test('fails mixed change with emoji md', async () => {
    repo = makeRepo();
    repo.write('rapitas-backend/routes/c.ts', 'export const c = 1;\n');
    repo.write('docs/new.md', BAD_MD);
    const checks = await runCatalogChecks(repo.dir, ['rapitas-backend/routes/c.ts', 'docs/new.md']);
    const style = styleOf(checks);
    expect(style).toHaveLength(1);
    expect(style[0]).toMatchObject({ ran: true, ok: false, failureFiles: ['docs/new.md'] });
    expect(style[0]!.details).toContain('docs/new.md:3 emoji');
  });

  test('passes mixed change with clean md', async () => {
    repo = makeRepo();
    repo.write('docs/new.md', GOOD_MD);
    const style = styleOf(await runCatalogChecks(repo.dir, ['a.ts', 'docs/new.md']));
    expect(style).toHaveLength(1);
    expect(style[0]).toMatchObject({ ran: true, ok: true });
  });

  test('a deleted md is not read and does not fail', async () => {
    repo = makeRepo();
    const style = styleOf(await runCatalogChecks(repo.dir, ['a.ts', 'docs/gone.md']));
    expect(style).toHaveLength(1);
    expect(style[0]).toMatchObject({ ran: true, ok: true });
  });

  test('fails on a box-drawing diagram too', async () => {
    repo = makeRepo();
    repo.write('docs/d.md', '# T\n\n' + String.fromCodePoint(0x250c) + '\n');
    const style = styleOf(await runCatalogChecks(repo.dir, ['a.ts', 'docs/d.md']));
    expect(style[0]).toMatchObject({ ok: false });
    expect(style[0]!.details).toContain('docs/d.md:3 diagram');
  });

  test('does not run docs-style when no md is changed', async () => {
    repo = makeRepo();
    expect(styleOf(await runCatalogChecks(repo.dir, ['a.ts']))).toHaveLength(0);
    expect(styleOf(await runCatalogChecks(repo.dir, []))).toHaveLength(0);
  });

  test('skips archive-only markdown', async () => {
    repo = makeRepo();
    repo.write('docs/archive/old.md', BAD_MD);
    expect(styleOf(await runCatalogChecks(repo.dir, ['a.ts', 'docs/archive/old.md']))).toHaveLength(
      0,
    );
  });

  test('skips txt and rst in mixed change', async () => {
    repo = makeRepo();
    repo.write('notes.txt', BAD_MD);
    repo.write('notes.rst', BAD_MD);
    const checks = await runCatalogChecks(repo.dir, ['a.ts', 'notes.txt', 'notes.rst']);
    expect(styleOf(checks)).toHaveLength(0);
  });

  test('does not duplicate in docs-only change', async () => {
    repo = makeRepo();
    repo.write('docs/new.md', BAD_MD);
    expect(styleOf(await runCatalogChecks(repo.dir, ['docs/new.md']))).toHaveLength(1);
  });

  test('normalizes backslash paths', async () => {
    repo = makeRepo();
    repo.write('docs/archive/old.md', BAD_MD);
    expect(styleCheckedDocs(['a.ts', 'docs\\archive\\old.md', 'docs\\x.md'])).toEqual([
      'docs/x.md',
    ]);
    const checks = await runCatalogChecks(repo.dir, ['a.ts', 'docs\\archive\\old.md']);
    expect(styleOf(checks)).toHaveLength(0);
  });

  test('skips uppercase MD in mixed change', async () => {
    repo = makeRepo();
    repo.write('docs/UP.MD', BAD_MD);
    expect(styleOf(await runCatalogChecks(repo.dir, ['a.ts', 'docs/UP.MD']))).toHaveLength(0);
  });

  test('matches ci extension case rule', () => {
    // CI lists '*.md' via git ls-files, which is case-sensitive.
    expect(styleCheckedDocs(['A.MD', 'b.md'])).toEqual(['b.md']);
  });

  test('skips when script cannot load', async () => {
    repo = makeCatalogRepo();
    repo.write('docs/new.md', BAD_MD);
    const style = styleOf(await runCatalogChecks(repo.dir, ['a.ts', 'docs/new.md']));
    expect(style).toHaveLength(1);
    expect(style[0]).toMatchObject({ ran: false, ok: true });
  });

  test('failure hints include docs-style fix hint', () => {
    expect(CHECK_CATALOG.find((e) => e.id === 'docs-style')?.fixHint.length).toBeGreaterThan(0);
    const [hinted] = attachFailureHints(
      [{ name: 'docs-style', ran: true, ok: false, errorCount: 1, details: 'x' }],
      ['docs/a.md'],
    );
    expect(hinted!.gateMessage).toContain('Docs follow the style rules');
  });
});

/** `file:line rule "char"` for each violation, from the CLI's stderr. */
function cliViolations(dir: string): string[] {
  try {
    execFileSync('node', [STYLE_SCRIPT], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    return [];
  } catch (err) {
    const out = (err as { stderr: string }).stderr;
    return [...out.matchAll(/- (\S+:\d+ \w+ "[^"]*")/g)].map((m) => m[1]!);
  }
}

describe('in-process verdict equals the CLI', () => {
  test('same violation set for a bad and a clean document', async () => {
    repo = makeRepo();
    repo.write('docs/bad.md', BAD_MD);
    repo.write('docs/good.md', GOOD_MD);
    repo.write('a.ts', 'export const a = 1;\n');
    repo.git('add', '-A'); // the CLI lists tracked files only
    const cli = cliViolations(repo.dir).sort();
    const changed = ['a.ts', 'docs/bad.md', 'docs/good.md'];
    const style = styleOf(await runCatalogChecks(repo.dir, changed));
    const mine = style[0]!.details.split('\n').slice(1).sort();
    expect(cli).toHaveLength(1);
    expect(mine).toEqual(cli);
  });
});

describe('CLI parity with several violations and an exception', () => {
  test('multiple lines, rules and files, with an allowed char', async () => {
    repo = makeCatalogRepo({
      [STYLE_SCRIPT]: readFileSync(join(REPO, STYLE_SCRIPT), 'utf8'),
      [IGNORE]: JSON.stringify({
        exceptions: [{ file: 'docs/allowed.md', chars: MARK, reason: 'literal tool output' }],
      }),
      'docs/allowed.md': `x ${MARK}\n`,
    });
    const box = String.fromCodePoint(0x250c);
    repo.write('docs/multi.md', `${MARK} a\nok\n${box}\n${MARK}\n`);
    repo.write('docs/other.md', `b ${MARK}\n`);
    repo.write('a.ts', 'export const a = 1;\n');
    repo.git('add', '-A');
    const cli = cliViolations(repo.dir).sort();
    const changed = ['a.ts', 'docs/allowed.md', 'docs/multi.md', 'docs/other.md'];
    const style = styleOf(await runCatalogChecks(repo.dir, changed));
    const mine = style[0]!.details.split('\n').slice(1).sort();
    expect(cli).toHaveLength(4);
    expect(mine).toEqual(cli);
  });
});
