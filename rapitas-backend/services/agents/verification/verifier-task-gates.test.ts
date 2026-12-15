/**
 * verifier-task-gates.test
 *
 * Boundaries of the tamper tripwire's "was this protected file planned?" rule:
 * a plan.md declaration fence listing files is the only source when present;
 * without a usable fence the older body-based matching is unchanged.
 */
import { describe, expect, test } from 'bun:test';
import { parsePlanFiles } from './scope-check';
import { tamperCheck } from './verifier-task-gates';

const PROTECTED = 'rapitas-backend/services/agents/verification/x.ts';
const RELATIVE = 'services/agents/verification/x.ts';
const BODY = ['## 変更予定ファイル', '', `- \`${RELATIVE}\` は変更しません`, ''].join('\n');

const fence = (json: string) => [BODY, '```json:plan-declaration', json, '```'].join('\n');
const declaring = (...files: string[]) => fence(JSON.stringify({ version: 1, files }));

/** Same arguments as the two production callers pass. */
const run = (plan: string, changed: string[] = [PROTECTED]) =>
  tamperCheck(changed, parsePlanFiles(plan), plan);

describe('tamperCheck — a declaration with files is the only source', () => {
  test('本文の記載だけでは計画済みにしない', () => {
    const result = run(declaring('src/foo.ts'));
    expect(result?.ok).toBe(false);
    expect(result?.errorCount).toBe(1);
    expect(result?.details).toContain(PROTECTED);
    expect(result?.details).toContain('宣言の files');
  });

  test.each([
    ['repo-relative', PROTECTED],
    ['package-relative', RELATIVE],
    ['recursive glob', 'services/agents/verification/**'],
    ['directory', 'services/agents/verification/'],
    ['single-character glob', 'services/agents/verification/?.ts'],
  ])('rapitas-*/ を外した形で一致する: %s', (_name, entry) => {
    expect(run(declaring(entry))?.ok).toBe(true);
  });

  test('rapitas-*/ を外した形で一致する: backend 以外のパッケージ', () => {
    const changed = ['rapitas-desktop/services/agents/verification/x.ts'];
    expect(tamperCheck(changed, [], declaring(RELATIVE))?.ok).toBe(true);
  });

  test.each([
    ['別の場所の同名ファイル', RELATIVE, `vendor/${RELATIVE}`],
    ['別パッケージの同名ファイル', PROTECTED, `rapitas-frontend/${RELATIVE}`],
    ['ファイル名だけ', 'x.ts', PROTECTED],
    ['末尾だけの指定', 'verification/x.ts', PROTECTED],
    ['部分文字列', 'services/agents/verification/x', PROTECTED],
  ])('任意の末尾一致と部分一致では通さない: %s', (_name, entry, changed) => {
    // The plan files also hold the entry, as a body mention would.
    expect(tamperCheck([changed], [entry], declaring(entry))?.ok).toBe(false);
  });

  test('大文字小文字の違いは同じパスとして扱う', () => {
    const upper = 'Rapitas-Backend/Services/Agents/Verification/X.ts';
    expect(tamperCheck([PROTECTED], [], declaring(upper))?.ok).toBe(true);
    expect(tamperCheck([upper], [], declaring(RELATIVE))?.ok).toBe(true);
  });

  test('バックスラッシュ区切りでも同じ判定になる', () => {
    const win = PROTECTED.replace(/\//g, '\\');
    expect(tamperCheck([PROTECTED], [], declaring(win))?.ok).toBe(true);
    expect(tamperCheck([win], [], declaring(RELATIVE))?.ok).toBe(true);
    expect(tamperCheck([win], [PROTECTED], declaring('src/foo.ts'))?.ok).toBe(false);
  });

  test('only the undeclared one of two protected files is reported', () => {
    const second = 'rapitas-backend/services/agents/verification/y.ts';
    const result = run(declaring(PROTECTED), [PROTECTED, second]);
    expect(result?.errorCount).toBe(1);
    expect(result?.details).toContain(second);
  });

  test('an allowlist passed as plan files is ignored', () => {
    expect(tamperCheck([PROTECTED], [PROTECTED], declaring('src/foo.ts'))?.ok).toBe(false);
  });

  test('no protected change returns null', () => {
    expect(run(declaring('src/foo.ts'), ['src/foo.ts'])).toBeNull();
    expect(run(declaring('src/foo.ts'), [])).toBeNull();
  });
});

describe('tamperCheck — a declared single file never covers what is under it', () => {
  // A directory may be named like a file; the approval hold lets such an entry
  // through as one file, so it must not allow anything below it.
  test.each([
    ['services/agents/verification/fixtures.ts', 'x.ts'],
    ['services/agents/verification/data.json', 'x.ts'],
    ['services/agents/verification/generated.v1', 'x.ts'],
    ['services/agents/verification/cache.d', 'x.ts'],
    ['.github/workflows/ci.yml', 'extra.yml'],
    ['.github/workflows/generated.v1', 'ci.yml'],
    ['.husky/pre-commit', 'run'],
    ['.husky/hooks.d', 'pre-commit'],
  ])('名指しの宣言は配下を許さない: %s', (entry, child) => {
    expect(tamperCheck([`${entry}/${child}`], [], declaring(entry))?.ok).toBe(false);
    // The package-stripped comparison must not reach below the entry either.
    const packaged = `rapitas-backend/${entry}/${child}`;
    expect(tamperCheck([packaged], [], declaring(entry))?.ok).toBe(false);
    expect(tamperCheck([entry], [], declaring(entry))?.ok).toBe(true);
  });

  // A trailing `/` declares a directory: held for a person, then covers below.
  test.each([
    ['services/agents/verification/generated.v1/', 'x.ts'],
    ['services/agents/verification/cache.d/', 'x.ts'],
    ['.github/workflows/generated.v1/', 'ci.yml'],
    ['.husky/hooks.d/', 'pre-commit'],
  ])('ディレクトリの宣言は配下を覆う: %s', (entry, child) => {
    expect(tamperCheck([`${entry}${child}`], [], declaring(entry))?.ok).toBe(true);
  });
});

describe('tamperCheck — without a usable declaration the body rule is unchanged', () => {
  test.each([
    ['no fence', BODY],
    ['empty files', declaring()],
    ['broken JSON', fence('{"files": [')],
  ])('宣言が使えない計画は本文の照合のまま: %s', (_name, plan) => {
    const result = run(plan);
    expect(result?.ok).toBe(true);
    expect(result).toEqual(tamperCheck([PROTECTED], parsePlanFiles(plan)));
    // A partial match still counts without a declaration, as before.
    expect(tamperCheck([PROTECTED], ['verification/x'], plan)?.ok).toBe(true);
  });

  test.each([null, undefined, ''])(
    '宣言が使えない計画は本文の照合のまま: plan content %p',
    (content) => {
      expect(tamperCheck([PROTECTED], [PROTECTED], content)?.ok).toBe(true);
      const failed = tamperCheck([PROTECTED], null, content);
      expect(failed?.ok).toBe(false);
      expect(failed?.details).not.toContain('宣言の files');
    },
  );
});
