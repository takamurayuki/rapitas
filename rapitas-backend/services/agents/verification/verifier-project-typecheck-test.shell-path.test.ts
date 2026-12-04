/**
 * verifier-project-typecheck-test.shell-path.test
 *
 * A test path that cannot be handed to the shell safely must never reach a
 * command, and must fail the check instead of being skipped (task 1610).
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { buildScopedTestCommands } from './related-tests';
import * as triage from './test-triage';
import { testProject } from './verifier-project-typecheck-test';

/** Real processes need far more than bun's default 5s budget. */
const TIMEOUT_MS = 60_000;
const ENV_KEYS = ['RAPITAS_VERIFY_TESTS', 'RAPITAS_TEST_TRIAGE'] as const;
const header = "const test = require('node:test');\n";
const passing = `${header}test('one', () => {});\n`;
// Leaves a marker behind if it is ever executed.
const marking = `${header}require('fs').writeFileSync('ran-marker', '');\ntest('m', () => {});\n`;

let root: string;
let saved: Array<string | undefined>;

function put(file: string, content: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
}

beforeEach(() => {
  saved = ENV_KEYS.map((key) => process.env[key]);
  ENV_KEYS.forEach((key) => delete process.env[key]);
  root = mkdtempSync(join(tmpdir(), 'rapitas-shell-path-'));
  put('package.json', '{"name":"fixture"}');
});

afterEach(() => {
  ENV_KEYS.forEach((key, i) => {
    if (saved[i] === undefined) delete process.env[key];
    else process.env[key] = saved[i];
  });
  rmSync(root, { recursive: true, force: true });
});

describe('testProject with a path the shell cannot take safely', () => {
  test.each([
    ['scripts/x$case.test.cjs', true],
    ['scripts/x${case}.test.mjs', true],
    ['scripts/$dir/y.test.cjs', true],
    ['scripts/x`y.test.cjs', true],
    // Windows cannot create this name, so it is only passed as a changed file.
    ['scripts/x"y.test.cjs', false],
  ])(
    '%s: not in any command, and the check fails with the path',
    async (file, create) => {
      if (create) put(file, file.endsWith('.mjs') ? "import 'node:test';\n" : marking);

      const commands = buildScopedTestCommands(root, root, [file]) ?? [];
      expect(commands.join('\n')).not.toContain(file);

      const check = await testProject(root, root, [file]);
      expect(check).toMatchObject({ name: 'test', ran: true, ok: false });
      expect(check!.errorCount).toBeGreaterThanOrEqual(1);
      expect(check!.details).toContain('シェルで安全に渡せないパス');
      expect(check!.details).toContain(JSON.stringify(file));
      expect(check!.passedCount).toBeUndefined();
      expect(existsSync(join(root, 'ran-marker'))).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    'safe tests beside it still run and are counted, and the check fails',
    async () => {
      put('scripts/ok.test.cjs', passing);
      put('scripts/x$case.test.cjs', marking);
      const check = await testProject(root, root, [
        'scripts/ok.test.cjs',
        'scripts/x$case.test.cjs',
      ]);
      expect(check).toMatchObject({ ran: true, ok: false, errorCount: 1, passedCount: 1 });
      expect(existsSync(join(root, 'ran-marker'))).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    'triage finding no new failure cannot pass it, and never receives the path',
    async () => {
      put('scripts/ok.test.cjs', `${header}test('broken', () => { throw new Error('x'); });\n`);
      put('scripts/x$case.test.cjs', marking);
      const spy = spyOn(triage, 'triageTestFailures').mockResolvedValue({
        preExisting: ['scripts/ok.test.cjs'],
        newFailures: [],
      });
      try {
        const check = await testProject(root, root, [
          'scripts/ok.test.cjs',
          'scripts/x$case.test.cjs',
        ]);
        expect(check).toMatchObject({ ran: true, ok: false, errorCount: 1 });
        expect(spy.mock.calls[0]?.[2]).toEqual(['scripts/ok.test.cjs']);
      } finally {
        spy.mockRestore();
      }
    },
    TIMEOUT_MS,
  );

  test(
    'an ordinary path with spaces still runs',
    async () => {
      put('scripts/my dir/a b.test.cjs', passing);
      const check = await testProject(root, root, ['scripts/my dir/a b.test.cjs']);
      expect(check).toMatchObject({ ran: true, ok: true, errorCount: 0, passedCount: 1 });
    },
    TIMEOUT_MS,
  );
});
