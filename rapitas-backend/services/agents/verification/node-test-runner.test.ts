/**
 * node-test-runner.test
 *
 * Unit tests for node:test detection, command building and TAP reading, plus
 * the measurement and command selection that use them (task 1610).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { runNamedTests } from './named-tests';
import {
  buildNodeTestCommand,
  isNodeTestFile,
  parseNodeTapReport,
  withNodeReporter,
} from './node-test-runner';
import { buildFileScopedCommand, buildScopedTestCommands } from './related-tests';
import { runMeasuredTest } from './verification-test-measurement';
import { testProject } from './verifier-project-typecheck-test';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'rapitas-node-runner-'));
  mkdirSync(join(root, 'scripts'));
  const files: Record<string, string> = {
    'a.test.cjs': "const test = require('node:test');",
    'b.test.mjs': "import { test } from 'node:test';",
    'bun.test.cjs': "const { test } = require('bun:test');",
    'e.test.mjs': "import { test } from 'bun:test';",
    'e.mjs': 'export default 1;',
    'c.test.js': "const test = require('node:test');",
    'd.spec.cjs': "const test = require('node:test');",
    'a.cjs': 'module.exports = 1;',
  };
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(root, 'scripts', name), content);
  }
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A complete TAP report; `body` holds the result lines. */
function tap(
  counts: { tests: number; pass?: number; fail?: number; skipped?: number; todo?: number },
  body = 'ok 1 - one\n',
): string {
  const { tests, pass = 0, fail = 0, skipped = 0, todo = 0 } = counts;
  return (
    `TAP version 13\n${body}1..1\n# tests ${tests}\n# suites 0\n# pass ${pass}\n# fail ${fail}\n` +
    `# cancelled 0\n# skipped ${skipped}\n# todo ${todo}\n# duration_ms 12.5\n`
  );
}

describe('isNodeTestFile: name first, other runners excluded', () => {
  test.each([
    ['scripts/a.test.cjs', true],
    ['scripts/b.test.mjs', true],
    ['scripts/bun.test.cjs', false],
    ['scripts/c.test.js', true],
    ['scripts/d.spec.cjs', false],
    ['scripts/e.test.mjs', false],
    ['scripts/c.test.ts', false],
    // Unreadable: handed to node --test so the failure is visible.
    ['scripts/missing.test.cjs', true],
  ])('%s -> %p', (file, expected) => {
    expect(isNodeTestFile(root, file)).toBe(expected);
  });
});

describe('isNodeTestFile: every valid way to load node:test', () => {
  const detect = (content: string) => {
    writeFileSync(join(root, 'scripts', 'probe.test.cjs'), content);
    return isNodeTestFile(root, 'scripts/probe.test.cjs');
  };

  test.each([
    ["require(/* runner */ 'node:test')", "const test = require(/* runner */ 'node:test');"],
    ["require /* runner */ ('node:test')", "const test = require /* runner */ ('node:test');"],
    ["from /* runner */ 'node:test'", "import test from /* runner */ 'node:test';"],
    [
      "import(/* runner */ 'node:test')",
      "const { test } = await import(/* runner */ 'node:test');",
    ],
    ['line comment before the specifier', "const test = require( // runner\n  'node:test');"],
    ['newlines between the tokens', "const test = require\n(\n'node:test'\n);"],
    ['template literal specifier', 'const test = require(`node:test`);'],
    ["side-effect import /* c */ 'node:test'", "import /* c */ 'node:test';"],
    ['import(...) with a line comment', "await import( // c\n 'node:test');"],
    ['re-export from node:test', "export { test } from /* c */ 'node:test';"],
    ['a node:test subpath', "const r = require('node:test/reporters');"],
    ['a shebang line first', "#!/usr/bin/env node\nconst test = require('node:test');"],
    [
      'a byte-order mark before the shebang',
      `${String.fromCharCode(0xfeff)}#!/usr/bin/env node\nconst test = require('node:test');`,
    ],
    ['only a helper that wraps node:test', "const test = require('./helpers/test-utils.cjs');"],
    ['node:test only as a plain string', "const name = 'node:test';"],
    ['no runner import at all', "const a = require(/* c */ 'node:assert');"],
    ['other runners only in comments', "// require('bun:test')\n/* import 'vitest' */"],
    [
      'other runners only in strings',
      'const s = "require(\'jest\')"; const t = `from "bun:test"`;',
    ],
    // A broken test must fail visibly, never be skipped silently.
    ['a syntax error', "const test = require('node:test'); const = ;"],
  ])('%s is a node test', (_label, content) => {
    expect(detect(content)).toBe(true);
  });

  test.each([
    ['bun:test with a comment', "const { test } = require(/* c */ 'bun:test');"],
    ['bun:test beside node:test in a comment', "const t = require('bun:test');\n// node:test"],
    ['bun:test after a shebang', "#!/usr/bin/env node\nconst t = require('bun:test');"],
    ['vitest', "const { test } = require('vitest');"],
    ['@jest/globals', "const { test } = require('@jest/globals');"],
    ['jest', "const jest = require('jest');"],
  ])('%s is not a node test', (_label, content) => {
    expect(detect(content)).toBe(false);
  });
});

describe('isNodeTestFile: .test.js needs a direct node:test load', () => {
  const detect = (content: string, name = 'probe.test.js') => {
    writeFileSync(join(root, 'scripts', name), content);
    return isNodeTestFile(root, `scripts/${name}`);
  };

  test.each([
    ['require of node:test is a node test', "const test = require('node:test');"],
    ['import of node:test is a node test', "import { test } from 'node:test';"],
    ['dynamic import of node:test is a node test', "await import('node:test');"],
    ['re-export of node:test is a node test', "export { test } from 'node:test';"],
    [
      'shebang before node:test is a node test',
      "#!/usr/bin/env node\nconst test = require('node:test');",
    ],
  ])('%s', (_label, content) => {
    expect(detect(content)).toBe(true);
  });

  test.each([
    ['another runner is not a node test: vitest', "const { test } = require('vitest');"],
    ['another runner is not a node test: bun:test', "import { test } from 'bun:test';"],
    ['another runner is not a node test: jest', "const jest = require('jest');"],
    ['another runner is not a node test: @jest/globals', "require('@jest/globals');"],
    [
      'node:test beside another runner is not a node test',
      "require('node:test');\nrequire('vitest');",
    ],
    ['no import is not a node test', "const a = require('node:assert');"],
    ['no import is not a node test: empty file', ''],
    ['a helper only is not a node test', "require('./helpers/test-utils.cjs');"],
    [
      'node:test in a string or comment is not a node test',
      "// require('node:test')\nconst s = 'node:test';",
    ],
    ['subpath or require.resolve is not a node test: subpath', "require('node:test/reporters');"],
    [
      'subpath or require.resolve is not a node test: require.resolve',
      "require.resolve('node:test');",
    ],
    ['a broken js test is not a node test', "const test = require('node:test'); const = ;"],
  ])('%s', (_label, content) => {
    expect(detect(content)).toBe(false);
  });

  test('an unreadable js test is not a node test', () => {
    expect(isNodeTestFile(root, 'scripts/missing.test.js')).toBe(false);
  });

  test('jsx is not a node test', () => {
    expect(detect("require('node:test');", 'probe.test.jsx')).toBe(false);
  });
});

describe('a node:test .test.js through the production entries', () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.RAPITAS_VERIFY_TESTS;
    delete process.env.RAPITAS_VERIFY_TESTS;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.RAPITAS_VERIFY_TESTS;
    else process.env.RAPITAS_VERIFY_TESTS = saved;
  });

  test('the real desktop js test gets a node command', async () => {
    const repo = resolve(import.meta.dir, '../../../..');
    const desktop = join(repo, 'rapitas-desktop');
    const file = 'rapitas-desktop/scripts/backend-resource-dedup.test.js';
    const planned = buildScopedTestCommands(desktop, repo, [file]);
    expect(planned).toHaveLength(1);
    expect(planned![0]).toMatch(/^node --test\b.*"scripts\/backend-resource-dedup\.test\.js"$/);

    // The gate's own entry, with a fake runner so nothing is executed.
    const launched: string[] = [];
    await testProject(desktop, repo, [file], {
      skipTriage: true,
      run: async (command) => {
        launched.push(command);
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    expect(launched).toHaveLength(1);
    expect(launched[0]).toMatch(/^node --test\b.*"scripts\/backend-resource-dedup\.test\.js"$/);
  });

  test('runNamedTests runs a named node:test js file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rapitas-node-named-'));
    try {
      const scripts = join(dir, 'rapitas-desktop', 'scripts');
      mkdirSync(scripts, { recursive: true });
      writeFileSync(join(dir, 'rapitas-desktop', 'package.json'), '{"name":"desktop"}');
      writeFileSync(
        join(scripts, 'named.test.js'),
        "const test = require('node:test');\ntest('one', () => {});\ntest('two', () => {});\n",
      );

      const check = await runNamedTests(dir, ['`rapitas-desktop/scripts/named.test.js`']);

      expect(check).toMatchObject({ ran: true, ok: true, passedCount: 2 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('opt-in full suite never widens a node-only scope', () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.RAPITAS_VERIFY_TESTS;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.RAPITAS_VERIFY_TESTS;
    else process.env.RAPITAS_VERIFY_TESTS = saved;
  });

  /** A package whose `test` script is node's runner, with one node test. */
  function fixture(lockfile: string | null): string {
    const dir = mkdtempSync(join(tmpdir(), 'rapitas-node-optin-'));
    mkdirSync(join(dir, 'scripts'));
    writeFileSync(join(dir, 'package.json'), '{"scripts":{"test":"node --test"}}');
    if (lockfile) writeFileSync(join(dir, lockfile), '');
    writeFileSync(join(dir, 'scripts', 'a.cjs'), 'module.exports = 1;');
    writeFileSync(join(dir, 'scripts', 'a.test.cjs'), "const test = require('node:test');");
    return dir;
  }

  test.each([
    ['1', null, 'npm run test'],
    ['true', 'pnpm-lock.yaml', 'pnpm run test'],
    ['1', 'yarn.lock', 'yarn run test'],
  ])('RAPITAS_VERIFY_TESTS=%s with %s: no %s', (flag, lockfile, fullSuite) => {
    process.env.RAPITAS_VERIFY_TESTS = flag;
    const dir = fixture(lockfile);
    try {
      const commands = buildScopedTestCommands(dir, dir, ['scripts/a.cjs']);
      expect(commands).not.toContain(fullSuite);
      expect(commands).toHaveLength(1);
      expect(commands![0]).toMatch(/^node --test\b.*"scripts\/a\.test\.cjs"$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('without node tests the existing opt-in full suite is kept', () => {
    process.env.RAPITAS_VERIFY_TESTS = '1';
    const dir = fixture(null);
    try {
      expect(buildScopedTestCommands(dir, dir, ['scripts/none.cjs'])).toEqual(['npm run test']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('commands', () => {
  test('runs exactly the given files, capped on small hosts', () => {
    expect(buildNodeTestCommand(['scripts/a.test.cjs'], 4)).toBe(
      'node --test --test-concurrency=2 "scripts/a.test.cjs"',
    );
    expect(buildNodeTestCommand(['scripts/a.test.cjs'], 8)).toBe(
      'node --test "scripts/a.test.cjs"',
    );
  });

  test('reporter flags go before the file arguments', () => {
    const command = withNodeReporter('node --test "a.test.cjs"', 'C:\\t\\r.tap');
    expect(command).toContain('--test-reporter=tap --test-reporter-destination="C:/t/r.tap"');
    expect(command.endsWith(' "a.test.cjs"')).toBe(true);
  });

  test('without a test script, one command per related node test and no directory', () => {
    const commands = buildScopedTestCommands(root, root, ['scripts/a.cjs']);
    expect(commands).toHaveLength(1);
    expect(commands![0]).toMatch(/^node --test( --test-concurrency=\d+)? "scripts\/a\.test\.cjs"$/);
  });

  test('a bun:test .test.mjs gets no node command', () => {
    expect(buildScopedTestCommands(root, root, ['scripts/e.mjs'])).toBeNull();
  });

  test('empty input and a source without any test give null', () => {
    expect(buildScopedTestCommands(root, root, [])).toBeNull();
    expect(buildScopedTestCommands(root, root, ['scripts/none.cjs'])).toBeNull();
  });

  test('red-state / triage commands: node alone, and chained when mixed', () => {
    expect(buildFileScopedCommand(root, ['scripts/a.test.cjs'], 8)).toBe(
      'node --test "scripts/a.test.cjs"',
    );
    expect(buildFileScopedCommand(root, ['scripts/a.test.cjs', 'x.test.ts'], 8)).toBe(
      'node --test "scripts/a.test.cjs" && bun test --isolate "x.test.ts"',
    );
  });
});

describe('parseNodeTapReport', () => {
  const read = (raw: string) => parseNodeTapReport(raw, root, 'scripts/a.test.cjs');
  const reason = { reason: expect.any(String) };

  test('reads passed counts, also with CRLF and with failures', () => {
    expect(read(tap({ tests: 2, pass: 2 }))).toEqual({ passed: 2, failed: 0 });
    expect(read(tap({ tests: 2, pass: 2 }).replace(/\n/g, '\r\n'))).toEqual({
      passed: 2,
      failed: 0,
    });
    expect(read(tap({ tests: 1, fail: 1 }, 'not ok 1 - one\n'))).toEqual({ passed: 0, failed: 1 });
  });

  test('ignores a fake count printed by a test', () => {
    expect(read(tap({ tests: 1, pass: 1 }, '# pass 999\nok 1 - one\n'))).toEqual({
      passed: 1,
      failed: 0,
    });
  });

  test('does not count the entry named after the file itself', () => {
    const self = resolve(root, 'scripts/a.test.cjs').replace(/\\/g, '\\\\');
    expect(read(tap({ tests: 1, pass: 1 }, `ok 1 - ${self}\n`))).toEqual(reason);
  });

  test.each([
    ['empty', ''],
    ['not TAP', '# tests 1\n'],
    ['cut off', tap({ tests: 1, pass: 1 }).split('# duration_ms')[0]!],
    ['text after the summary', `${tap({ tests: 1, pass: 1 })}ok 2 - late\n`],
    ['counts do not add up', tap({ tests: 3, pass: 1 })],
    ['zero tests', tap({ tests: 0 }, '')],
    ['all skipped', tap({ tests: 1, skipped: 1 })],
    ['all todo', tap({ tests: 1, todo: 1 })],
  ])('%s is unreadable', (_label, raw) => {
    expect(read(raw)).toEqual(reason);
  });
});

describe('runMeasuredTest for node commands', () => {
  const command = 'node --test --test-concurrency=2 "scripts/a.test.cjs"';
  const exit = (code: number) => async () => ({ code, stdout: '', stderr: '' });

  test.each([
    ['a timeout', command, 124, 'timed out'],
    ['no report (node could not start)', command, 1, 'no report'],
  ])('%s gives a reason and no count', async (_label, cmd, code, text) => {
    const measured = await runMeasuredTest(cmd, root, 1000, exit(code));
    expect(measured.unreadableReason).toContain(text);
    expect(measured.passedCount).toBeUndefined();
  });

  test('two files in one command are not counted', async () => {
    const measured = await runMeasuredTest(
      'node --test "a.test.cjs" "b.test.cjs"',
      root,
      1000,
      async (cmd) => {
        writeFileSync(cmd.match(/destination="([^"]+)"/)![1]!, tap({ tests: 1, pass: 1 }));
        return { code: 0, stdout: '', stderr: '' };
      },
    );
    expect(measured.unreadableReason).toContain('one file');
    expect(measured.passedCount).toBeUndefined();
  });

  test('bun runs keep their shape: no reason even without a report', async () => {
    const measured = await runMeasuredTest('bun test "a"', root, 1000, exit(1));
    expect(measured.unreadableReason).toBeUndefined();
  });
});
