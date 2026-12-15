/**
 * resolve-verify — the check a strategy-resolved merge must pass
 *
 * Gate, git grep and test run are injected, except for the importer search
 * (real git) and the timeout case, which kills a real `bun test` process.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { createResolvedVerifier, type ResolveVerifyDeps } from './resolve-verify';

const noMatch = { code: 1, stdout: '' };
/** One `git grep -z -o` record: the test file and the import it matched. */
const hit = (path: string, spec: string) => ({ code: 0, stdout: `${path}\0from '${spec}'\n` });

function make(over: Partial<ResolveVerifyDeps> = {}) {
  const ran: string[][] = [];
  const deps: ResolveVerifyDeps = {
    runGate: async () => true,
    runGrep: async () => noMatch,
    runTests: async (_cwd, files) => (ran.push(files), true),
    ...over,
  };
  return { verify: createResolvedVerifier({ taskId: 1, cwd: '/wt', deps }), ran };
}
const boom = async (): Promise<never> => {
  throw new Error('boom');
};

describe('createResolvedVerifier', () => {
  test('passes when the gate and the touched tests pass; runs only those files', async () => {
    const { verify, ran } = make({
      runGrep: async () => hit('rapitas-backend/services/foo.import.test.ts', './foo'),
    });
    const files = ['rapitas-backend/services/foo.ts', 'rapitas-backend/services/foo.test.ts'];
    expect(await verify(files)).toBe(true);
    expect(ran).toEqual([['services/foo.test.ts', 'services/foo.import.test.ts']]);
  });

  test('fails when the type/lint gate fails, without running tests', async () => {
    const { verify, ran } = make({ runGate: async () => false });
    expect(await verify(['rapitas-backend/services/foo.test.ts'])).toBe(false);
    expect(ran).toEqual([]);
  });

  test.each([
    ['the tests fail', { runTests: async () => false }],
    ['the gate throws', { runGate: boom }],
    ['the test run throws', { runTests: boom }],
  ])('fails when %s', async (_name, over) => {
    expect(await make(over).verify(['rapitas-backend/a.test.ts'])).toBe(false);
  });

  test.each([
    'rapitas-frontend/src/a.test.tsx',
    'rapitas-mobile/test/a_test.dart',
    'scripts/guard.test.cjs',
  ])('rejects a changed test outside the backend project: %s', async (file) => {
    const { verify, ran } = make();
    expect(await verify([file, 'rapitas-backend/a.test.ts'])).toBe(false);
    expect(ran).toEqual([]);
  });

  test('rejects an importing test found outside the backend project', async () => {
    const { verify } = make({
      runGrep: async () => hit('rapitas-frontend/src/a.test.tsx', './a'),
    });
    expect(await verify(['rapitas-frontend/src/a.ts'])).toBe(false);
  });

  test('fails when git grep errors', async () => {
    const { verify, ran } = make({ runGrep: async () => ({ code: 128, stdout: '' }) });
    expect(await verify(['rapitas-backend/services/foo.ts'])).toBe(false);
    expect(await make({ runGrep: boom }).verify(['rapitas-backend/services/foo.ts'])).toBe(false);
    expect(ran).toEqual([]);
  });

  test('accepts git grep with no matches', async () => {
    expect(await make().verify(['rapitas-backend/services/foo.ts'])).toBe(true);
  });

  test('a change with no test files passes on the gate alone', async () => {
    const { verify, ran } = make();
    expect(await verify(['rapitas-mobile/lib/a.part.dart'])).toBe(true);
    expect(await verify([])).toBe(true);
    expect(ran).toEqual([]);
  });
});

describe('createResolvedVerifier importer search (real git)', () => {
  const GIT_TIMEOUT = 30_000; // real git under a loaded gate run can exceed bun's 5 s default
  const roots: string[] = [];
  afterAll(() => {
    for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5 });
  });

  /** Puts `files` into a fresh repo's index and verifies `changed` with failing tests. */
  async function search(files: Record<string, string>, changed: string) {
    const root = mkdtempSync(join(tmpdir(), 'resolve-verify-grep-'));
    roots.push(root);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });
    const ran: string[] = [];
    const ok = await createResolvedVerifier({
      taskId: 1,
      cwd: root,
      deps: { runGate: async () => true, runTests: async (_c, f) => (ran.push(...f), false) },
    })([changed]);
    return { ok, ran };
  }

  const FOO = 'rapitas-backend/services/foo.ts';
  const DIR = 'rapitas-backend/services/dir/index.ts';
  const CJS = 'rapitas-backend/scripts/g.cjs';
  const JSON_FILE = 'rapitas-backend/config/a.json';
  const FROM_FOO = "import { v } from './foo';\n";

  test.each([
    ['single quotes', FOO, 'services/c.test.ts', FROM_FOO],
    ['double quotes', FOO, 'services/c.test.ts', 'import { v } from "./foo";\n'],
    ['a spec file', FOO, 'services/c.spec.ts', FROM_FOO],
    ['an underscore test', FOO, 'services/c_test.ts', FROM_FOO],
    ['a js test with require', FOO, 'services/c.test.js', "const v = require('./foo');\n"],
    [
      'a wrapped dynamic import',
      FOO,
      'tests/c.test.ts',
      "await import(\n  '../services/foo'\n);\n",
    ],
    ['a side-effect import', FOO, 'services/c.test.ts', "import './foo';\n"],
    ['a .js specifier', FOO, 'services/c.test.ts', "import { v } from './foo.js';\n"],
    ['a directory import', DIR, 'services/c.test.ts', "import { v } from './dir';\n"],
    ['an explicit index', DIR, 'services/c.test.ts', "import { v } from './dir/index';\n"],
    ['a dot import', DIR, 'services/dir/c.test.ts', "import { v } from '.';\n"],
    ['a parent import', DIR, 'services/dir/__tests__/c.test.ts', "import { v } from '..';\n"],
    ['a changed .cjs file', CJS, 'scripts/g.test.ts', "const g = require('./g.cjs');\n"],
    ['a changed json file', JSON_FILE, 'config/c.test.ts', "import a from './a.json';\n"],
    ['a non-ASCII test path', FOO, 'services/日本語.test.ts', FROM_FOO],
  ])(
    'runs a direct importer: %s',
    async (_name, changed, testFile, source) => {
      const path = `rapitas-backend/${testFile}`;
      const res = await search({ [changed]: 'export const v = 1;\n', [path]: source }, changed);
      expect(res).toEqual({ ok: false, ran: [testFile] });
    },
    GIT_TIMEOUT,
  );

  test.each([
    ['a same-named module elsewhere', "import { v } from '../other/foo';\n"],
    ['a mock without an import', "mock.module('./foo', () => ({}));\n"],
    ['a bare package of the same name', "import { v } from 'foo';\n"],
    ['no import at all', 'const x = 1;\n'],
  ])(
    'does not treat %s as an importer',
    async (_name, source) => {
      const files = {
        [FOO]: 'export const v = 1;\n',
        'rapitas-backend/services/c.test.ts': source,
      };
      expect(await search(files, FOO)).toEqual({ ok: true, ran: [] });
    },
    GIT_TIMEOUT,
  );

  test.each([
    ['a root script test', FOO, 'scripts/c.test.ts', '../rapitas-backend/services/foo'],
    [
      'an aliased frontend test',
      'rapitas-frontend/src/lib/foo.ts',
      'rapitas-frontend/src/c.test.ts',
      '@/lib/foo',
    ],
    [
      'a Dart package import',
      'rapitas-mobile/lib/services/foo.dart',
      'rapitas-mobile/test/c_test.dart',
      'package:rapitas_mobile/services/foo.dart',
    ],
  ])(
    'rejects an importer it cannot run: %s',
    async (_name, changed, testFile, spec) => {
      const files = { [changed]: 'export const v = 1;\n', [testFile]: `import '${spec}';\n` };
      expect(await search(files, changed)).toEqual({ ok: false, ran: [] });
    },
    GIT_TIMEOUT,
  );
});

describe('createResolvedVerifier timeout (real process)', () => {
  const root = mkdtempSync(join(tmpdir(), 'resolve-verify-'));
  afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

  test('times out and returns false', async () => {
    mkdirSync(join(root, 'rapitas-backend'), { recursive: true });
    writeFileSync(
      join(root, 'rapitas-backend', 'slow.test.ts'),
      "import { test } from 'bun:test';\ntest('slow', () => Bun.sleep(20000), 30000);\n",
    );
    // Without a repo the importer search fails first and the run never starts.
    execFileSync('git', ['init', '-q'], { cwd: root });
    const verify = createResolvedVerifier({
      taskId: 1,
      cwd: root,
      timeoutMs: 1500,
      deps: { runGate: async () => true },
    });
    const started = Date.now();
    expect(await verify(['rapitas-backend/slow.test.ts'])).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1400);
    expect(Date.now() - started).toBeLessThan(15000);
  }, 40000);
});
