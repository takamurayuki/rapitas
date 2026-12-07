/**
 * ci-only-checks/unlisted-tests-check — case table (task 1836)
 *
 * Each case builds a throwaway backend tree (three gate lists, exclusions,
 * baseline) and runs the real judgement on it. The fixture baseline never
 * matches the committed pins, so every judged case also carries a pin note.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MAX_DETAIL_CHARS, type VerificationCheck } from '../verification-check-types';
import { runCiOnlyChecks } from './index';
import { hasUnlistedTestsGate, unlistedTestsCheck } from './unlisted-tests-check';

const CI = 'ci-gate-tests.txt';
const ROUTE = 'route-regression-tests.txt';
const SQLITE = 'sqlite-compat-tests.txt';
const A = 'services/a.test.ts';
const B = 'services/b.test.ts';

const PLAIN = "import { test } from 'bun:test';\ntest('x', () => {});\n";
const USES_SQLITE =
  "import { PrismaClient } from '../generated/prisma-sqlite';\nexport const db = new PrismaClient();\n";

interface Tree {
  /** Backend-relative test files and their content. */
  files?: Record<string, string>;
  ci?: string[];
  route?: string[];
  sqlite?: string[];
  baseline?: string[];
  exclusions?: string[];
  eol?: string;
}

let root: string | null = null;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = null;
});

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function makeTree(tree: Tree): string {
  root = mkdtempSync(join(tmpdir(), 'unlisted-1836-'));
  const backend = join(root, 'rapitas-backend');
  const text = (lines: string[] = []) => ['# list', ...lines, ''].join(tree.eol ?? '\n');
  const script = (name: string, content: string) => write(join(backend, 'scripts', name), content);
  script('check-unlisted-tests.ts', '// marker: this repository has the CI gate\n');
  script(CI, text(tree.ci));
  script(ROUTE, text(tree.route));
  script(SQLITE, text(tree.sqlite));
  script('ci-gate-unlisted-baseline.txt', text(tree.baseline));
  script(
    'ci-gate-unlisted-exclusions.json',
    JSON.stringify(
      (tree.exclusions ?? []).map((path) => ({ path, kind: 'deferred', reason: 'fixture' })),
    ),
  );
  for (const [path, content] of Object.entries(tree.files ?? {})) {
    write(join(backend, path), content);
  }
  return root;
}

const repoPath = (path: string) => `rapitas-backend/${path}`;

function judge(tree: Tree, changed: string[] = Object.keys(tree.files ?? {}).map(repoPath)) {
  return unlistedTestsCheck(makeTree(tree), changed);
}

function expectFail(check: VerificationCheck, files: string[], includes: string[]): void {
  expect(check.ok).toBe(false);
  expect(check.ran).toBe(true);
  expect(check.unverifiable).toBeUndefined();
  expect(check.failureFiles).toEqual(files.map(repoPath));
  for (const part of includes) expect(check.details).toContain(part);
}

function expectPass(check: VerificationCheck, ran = true): void {
  expect({ ok: check.ok, ran: check.ran, errors: check.errorCount }).toEqual({
    ok: true,
    ran,
    errors: 0,
  });
}

describe('unlisted-tests check', () => {
  test('変更0件は失敗しない', () => {
    expectPass(judge({ files: { [A]: PLAIN } }, []), false);
  });

  test('テストを足さない変更は失敗しない', () => {
    expectPass(
      judge({ files: { 'services/a.ts': 'export const a = 1;\n' } }, [
        repoPath('services/a.ts'),
        repoPath('services/deleted.test.ts'),
      ]),
      false,
    );
  });

  test('未登録テストは一覧名を示して失敗する', () => {
    const check = judge({ files: { [A]: PLAIN } });
    expectFail(check, [A], ['未登録', A, CI, ROUTE]);
    expect(check.errorCount).toBe(1);
    expect(check.name).toBe('unlisted-tests');
  });

  test('未登録の SQLite テストは sqlite-compat を示す', () => {
    const check = judge({ files: { [A]: USES_SQLITE } });
    expectFail(check, [A], ['未登録', A, SQLITE]);
    expect(check.details).not.toContain(CI);
    expect(check.details).not.toContain(ROUTE);
  });

  test('一覧に載っているテストは通る', () => {
    const C = 'services/c.test.ts';
    expectPass(
      judge({ files: { [A]: PLAIN, [B]: PLAIN, [C]: PLAIN }, ci: [A], route: [B], sqlite: [C] }),
    );
  });

  test('ci-gate の SQLite テストを指摘する', () => {
    expectFail(judge({ files: { [A]: USES_SQLITE }, ci: [A] }), [A], ['置き場所違い', CI, SQLITE]);
  });

  test('route-regression の SQLite テストを指摘する', () => {
    expectFail(
      judge({ files: { [A]: USES_SQLITE }, route: [A] }),
      [A],
      ['置き場所違い', ROUTE, SQLITE],
    );
  });

  test('二つの一覧に載る SQLite テストを指摘する', () => {
    expectFail(
      judge({ files: { [A]: USES_SQLITE }, ci: [A], sqlite: [A] }),
      [A],
      ['置き場所違い', CI],
    );
  });

  test('sqlite-compat の SQLite テストは通る', () => {
    expectPass(judge({ files: { [A]: USES_SQLITE }, sqlite: [A] }));
  });

  test('require と動的 import も検出する', () => {
    const required =
      "const { PrismaClient } = require('../generated/prisma-sqlite');\nnew PrismaClient();\n";
    const dynamic = "export const load = () => import('../../generated/prisma-sqlite/index.js');\n";
    expectFail(
      judge({ files: { [A]: required, [B]: dynamic }, ci: [A, B] }),
      [A, B],
      ['置き場所違い'],
    );
  });

  test('実行時に読み込まない記述は指摘しない', () => {
    const typeOnly =
      "import type { PrismaClient } from '../generated/prisma-sqlite';\nexport let db: PrismaClient;\n";
    const typeUse =
      "import { PrismaClient } from '../generated/prisma-sqlite';\nexport let db: PrismaClient;\n";
    const quoted = [
      `export const sample = "import x from '../generated/prisma-sqlite'";`,
      "// require('../generated/prisma-sqlite')",
      "/* await import('../generated/prisma-sqlite') */",
      '',
    ].join('\n');
    const C = 'services/c.test.ts';
    expectPass(judge({ files: { [A]: typeOnly, [B]: typeUse, [C]: quoted }, ci: [A, B, C] }));
  });

  test('差分外の違反では失敗しない', () => {
    expectPass(
      judge({ files: { [A]: PLAIN, [B]: USES_SQLITE, 'services/c.test.ts': PLAIN }, ci: [A, B] }, [
        repoPath(A),
      ]),
    );
  });

  test('固定値のずれは参考表示にする', () => {
    const check = judge({ files: { [A]: PLAIN }, ci: [A] });
    expectPass(check);
    expect(check.details).toContain('参考');
    expect(check.details).toContain('baseline sha256');
  });

  test('ベースライン済みの変更は通る', () => {
    expectPass(judge({ files: { [A]: PLAIN }, baseline: [A] }));
  });

  test('対象テストの二重の登録は失敗する', () => {
    expectFail(
      judge({ files: { [A]: PLAIN }, ci: [A], baseline: [A] }),
      [A],
      ['ベースライン', 'now in a manifest'],
    );
    rmSync(root!, { recursive: true, force: true });
    expectFail(
      judge({ files: { [A]: PLAIN }, ci: [A], exclusions: [A] }),
      [A],
      ['二重登録', 'ci-gate-unlisted-exclusions.json'],
    );
  });

  test('長い details でも違反が残る', () => {
    const names = Array.from(
      { length: 60 },
      (_, i) => `services/${'long-name-'.repeat(6)}${String(i).padStart(2, '0')}.test.ts`,
    );
    const check = judge({ files: Object.fromEntries(names.map((n) => [n, PLAIN])) });
    expectFail(check, names, ['未登録', CI, names[0]!]);
    expect(check.errorCount).toBe(60);
    expect(check.details.length).toBeLessThanOrEqual(MAX_DETAIL_CHARS);
  });

  test('大小文字違いは登録とみなさない', () => {
    expectFail(judge({ files: { [A]: PLAIN }, ci: ['services/A.test.ts'] }), [A], ['未登録']);
  });

  test('Windows の区切りと改行を吸収する', () => {
    const changed = [A, B].map((p) => repoPath(p).replace(/\//g, '\\'));
    // The same file reported with both separators must be judged once.
    const check = judge({ files: { [A]: PLAIN, [B]: PLAIN }, ci: [A], eol: '\r\n' }, [
      ...changed,
      repoPath(B),
    ]);
    expectFail(check, [B], ['未登録']);
    expect(check.errorCount).toBe(1);
  });

  test('CI の走査対象外は指摘しない', () => {
    const integration = 'tests/integration/x.test.ts';
    const frontend = 'rapitas-frontend/src/x.test.tsx';
    const workdir = makeTree({ files: { [integration]: PLAIN } });
    write(join(workdir, frontend), PLAIN);
    expectPass(unlistedTestsCheck(workdir, [repoPath(integration), frontend]), false);
  });

  test('入力を読めないときは通さない', () => {
    const unreadable = (breakInput: (scripts: string) => void) => {
      const workdir = makeTree({ files: { [A]: PLAIN }, ci: [A] });
      breakInput(join(workdir, 'rapitas-backend', 'scripts'));
      const check = unlistedTestsCheck(workdir, [repoPath(A)]);
      expect({ ok: check.ok, ran: check.ran, unverifiable: check.unverifiable }).toEqual({
        ok: false,
        ran: false,
        unverifiable: true,
      });
      rmSync(workdir, { recursive: true, force: true });
    };
    unreadable((scripts) => unlinkSync(join(scripts, ROUTE)));
    unreadable((scripts) => write(join(scripts, 'ci-gate-unlisted-exclusions.json'), '{ broken'));
  });
});

describe('unlisted-tests wiring', () => {
  test('runCiOnlyChecks reports the unlisted test as a failure', async () => {
    const workdir = makeTree({ files: { [A]: PLAIN } });
    expect(hasUnlistedTestsGate(workdir)).toBe(true);
    const checks = await runCiOnlyChecks(workdir, [repoPath(A)]);
    const check = checks.find((c) => c.name === 'unlisted-tests');
    expect(check?.ok).toBe(false);
    expect(check?.failureFiles).toEqual([repoPath(A)]);
  });

  test('対象外のリポジトリでは検査しない', async () => {
    const workdir = makeTree({ files: { [A]: PLAIN } });
    unlinkSync(join(workdir, 'rapitas-backend', 'scripts', 'check-unlisted-tests.ts'));
    expect(hasUnlistedTestsGate(workdir)).toBe(false);
    const checks = await runCiOnlyChecks(workdir, [repoPath(A)]);
    expect(checks.map((c) => c.name)).not.toContain('unlisted-tests');
  });
});
