/**
 * named-tests.boundaries.test
 *
 * Real-process regressions for the empty-diff named-test path: a name that cannot
 * be resolved exactly, run, and kept inside the worktree must fail the check
 * BEFORE any test process starts. Each runnable fixture test writes a marker file
 * outside the repository, so "did not run" is observed, not inferred.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

mock.module('../../../config/database', () => ({
  prisma: { task: { findUnique: () => Promise.resolve(null) } },
  ensureDatabaseConnection: () => Promise.resolve(),
}));
const { runNamedTests, extractNamedTests, scanNamedTests } = await import('./named-tests');

let root: string;
let outside: string;
let markers: string;

/** A passing node:test file that leaves `<markers>/<id>` behind when it runs. */
const markingTest = (id: string) => `const { test } = require('node:test');
require('node:fs').writeFileSync(${JSON.stringify(join(markers, id))}, 'ran');
test('passes', () => {});
`;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'named-bounds-'));
  outside = mkdtempSync(join(tmpdir(), 'named-outside-'));
  markers = mkdtempSync(join(tmpdir(), 'named-markers-'));
  const git = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], {
      cwd: root,
      windowsHide: true,
      stdio: 'ignore',
    });
  git('init', '--quiet');
  mkdirSync(join(root, 't'));
  mkdirSync(join(root, 'e2e'));
  writeFileSync(join(root, 'package.json'), '{"name":"f","private":true}\n');
  // The junction below must not count as a change, or the diff is not empty.
  writeFileSync(join(root, '.gitignore'), 'linked\n');
  writeFileSync(join(root, 't', 'ok.test.cjs'), markingTest('ok'));
  // A real file whose name ends in another name after a listed separator (rule 3).
  writeFileSync(join(root, 't', 'テスト、ok.test.cjs'), markingTest('glued'));
  writeFileSync(
    join(root, 'e2e', 'flow.spec.ts'),
    "import { test } from '@playwright/test';\ntest('e2e', async () => {});\n",
  );
  git('add', '.');
  git('commit', '--quiet', '-m', 'f');
  writeFileSync(join(outside, 'outside.test.cjs'), markingTest('outside'));
  // 'junction' needs no admin rights on Windows; POSIX ignores the type and makes a symlink.
  symlinkSync(outside, join(root, 'linked'), 'junction');
});
afterAll(() => {
  for (const dir of [root, outside, markers]) rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  for (const f of readdirSync(markers)) rmSync(join(markers, f), { force: true });
});

const ran = (id: string) => existsSync(join(markers, id));

describe('runNamedTests refuses before running anything (task 1699 F1-F4)', () => {
  test('control: a plain name runs and passes', async () => {
    const t = await runNamedTests(root, ['t/ok.test.cjs']);
    expect(t).toMatchObject({ ran: true, ok: true, passedCount: 1 });
    expect(ran('ok')).toBe(true);
  }, 60000);

  /** A refusal: nothing ran, the check fails, and no count exists to back a claim. */
  const expectRefused = (t: Awaited<ReturnType<typeof runNamedTests>>, named: string) => {
    expect(t).toMatchObject({ ran: false, ok: false });
    expect(t?.passedCount).toBeUndefined();
    expect(t?.details).toContain(named);
  };

  test.each([
    ['a $ in prose', 't/bad$ok.test.cjs を確認', 'bad$ok.test.cjs'],
    ['Japanese inside backticks', '`t/badあok.test.cjs` を確認', 'badあok.test.cjs'],
    ['Japanese glued between path parts', 't/badあok.test.cjsが通る', 'badあok.test.cjs'],
    ['half-width katakana glued in prose', 't/badｱok.test.cjs を確認', 'badｱok.test.cjs'],
    ['a full-width slash in prose', 't／ok.test.cjs を確認', 't／ok.test.cjs'],
    ['a comma glued to path text', 't/bad,ok.test.cjs を確認', 't/bad,ok.test.cjs'],
    ['an existing longer name past a separator', 'テスト、ok.test.cjs を確認', 'ok.test.cjs'],
  ])(
    'F1: %s is not cut down to another file',
    async (_l, text, named) => {
      expectRefused(await runNamedTests(root, [text]), named);
      expect(ran('ok')).toBe(false);
      expect(ran('glued')).toBe(false);
    },
    60000,
  );

  test('F2: a Playwright spec named next to a unit test is not silently dropped', async () => {
    expectRefused(
      await runNamedTests(root, ['t/ok.test.cjs と e2e/flow.spec.ts']),
      'e2e/flow.spec.ts',
    );
    expect(ran('ok')).toBe(false);
  }, 60000);

  test('F3: a file reached through a junction to outside the worktree never runs', async () => {
    expect(existsSync(join(root, 'linked', 'outside.test.cjs'))).toBe(true);
    expectRefused(
      await runNamedTests(root, ['linked/outside.test.cjs']),
      'linked/outside.test.cjs',
    );
    expect(ran('outside')).toBe(false);
  }, 60000);

  test('F4: one missing name stops the run before the others start (ran=false)', async () => {
    expectRefused(await runNamedTests(root, ['t/ok.test.cjs と t/nope.test.cjs']), 'nope.test.cjs');
    expect(ran('ok')).toBe(false);
  }, 60000);
});

describe('extractNamedTests token rules', () => {
  test('wrappers, punctuation and :line are stripped; trailing Japanese is a boundary', () => {
    expect(
      scanNamedTests([
        '`t/a.test.ts`、(t/b.test.ts:12) と「t/c.spec.tsx」を確認 t/d.test.cjsが通る',
      ]),
    ).toMatchObject({ names: ['t/a.test.ts', 't/b.test.ts', 't/c.spec.tsx', 't/d.test.cjs'] });
  });

  test('path text earlier in the same word rejects the word (it may be one longer name)', () => {
    for (const [word, tail] of [
      ['t/bad,ok.test.cjs', 'ok.test.cjs'],
      ['「t/c.spec.tsx」を確認。t/d.test.cjs', 't/d.test.cjs'],
      ['x(ok.test.cjs', 'ok.test.cjs'],
    ] as const) {
      const r = scanNamedTests([`${word} を確認`]);
      expect(r.rejected).toEqual([word]);
      expect(r.names).not.toContain(tail);
    }
  });

  test('a backtick span keeps its Japanese, so the whole name is rejected, not shortened', () => {
    expect(scanNamedTests(['`t/badあok.test.cjs` と テストt/e.test.tsを確認'])).toMatchObject({
      names: [],
      rejected: ['t/badあok.test.cjs', 'テストt/e.test.tsを確認'],
    });
  });

  test('only a listed separator may sit right before a name; anything else rejects the word', () => {
    const glued = ['ｱ', '／', '＄', 'д', 'é', '$', '@', '#', '%', '+', '~'];
    for (const ch of glued) {
      const word = `t/bad${ch}ok.test.cjs`;
      expect(scanNamedTests([`${word} を確認`])).toMatchObject({ names: [], rejected: [word] });
    }
  });

  test('a glob is a pattern, not a name, and is ignored', () => {
    expect(extractNamedTests(['automated-verifier*.test.ts と t/?.test.ts'])).toEqual([]);
  });
});
