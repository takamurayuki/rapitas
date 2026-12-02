/**
 * verify-claim.test-support
 *
 * Builds the throw-away git repository the empty-diff named-test claim tests run
 * against: one passing and one failing `node:test` file, committed, so the diff
 * is empty and the named tests are the only thing measured.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HEAD = "const { test } = require('node:test');\nconst a = require('node:assert');\n";

/**
 * Creates the fixture repository (`t/ok.test.cjs` with 2 passing tests,
 * `t/bad.test.cjs` and `t/bad,ok.test.cjs` with 1 failing test each) and
 * returns its path and a cleanup.
 *
 * @returns Repository root and its cleanup / リポジトリのパスと後始末
 */
export function makeNamedTestRepo(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'claim-named-'));
  const git = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], {
      cwd: root,
      windowsHide: true,
      stdio: 'ignore',
    });
  git('init', '--quiet');
  mkdirSync(join(root, 't'));
  writeFileSync(join(root, 'package.json'), '{"name":"f","private":true}\n');
  writeFileSync(
    join(root, 't', 'ok.test.cjs'),
    HEAD + "test('a', () => a.ok(true));\ntest('b', () => a.ok(true));\n",
  );
  writeFileSync(join(root, 't', 'bad.test.cjs'), HEAD + "test('r', () => a.ok(false));\n");
  // A failing test whose name ends in the passing one's name (task 1699 F1).
  writeFileSync(join(root, 't', 'bad,ok.test.cjs'), HEAD + "test('r', () => a.ok(false));\n");
  git('add', '.');
  git('commit', '--quiet', '-m', 'f');
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
