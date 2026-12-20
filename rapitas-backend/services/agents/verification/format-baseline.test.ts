/**
 * format-baseline.test
 *
 * A file that did not follow prettier before the change is not the change's
 * failure, unless the project enforces formatting itself. Real git repositories
 * and the real prettier binary.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { formatProject } from './verifier-project-format';

const GOOD = 'export const a = 1;\n';
const BAD = 'export const a=1\n';
const SUB = 'frontend';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    // The link goes first so the removal can never reach the shared node_modules.
    const link = join(d, SUB, 'node_modules');
    if (process.platform === 'win32') rmdirSync(link);
    else unlinkSync(link);
    rmSync(d, { recursive: true, force: true });
  }
});

/** A repository whose base commit has `base`, with `change` written on top. */
function repo(
  base: Record<string, string>,
  change: Record<string, string>,
  scripts: Record<string, string> = {},
): string {
  const dir = mkdtempSync(join(tmpdir(), 'rapitas-format-base-'));
  dirs.push(dir);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  const put = (files: Record<string, string>) => {
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), body);
    }
  };
  git('init', '-q', '-b', 'develop');
  put({ [`${SUB}/package.json`]: JSON.stringify({ private: true, scripts }), ...base });
  git('add', '-A');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'base');
  put(change);
  symlinkSync(
    realpathSync(join(import.meta.dir, '../../../node_modules')),
    join(dir, SUB, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  return dir;
}

const check = (dir: string, files: string[]) => formatProject(join(dir, SUB), dir, files);
const FILE = `${SUB}/src/a b.ts`;

describe('formatProject against the base of the change', () => {
  test('a file that was already unformatted is not a failure', async () => {
    const dir = repo({ [FILE]: BAD }, { [FILE]: `${BAD}export const b=2\n` });
    const result = await check(dir, [FILE]);
    expect(result).toMatchObject({ name: 'format', ran: true, ok: true, errorCount: 0 });
    expect(result?.details).toContain('src/a b.ts');
  }, 60_000);

  test.each([
    ['a file the change broke', { [FILE]: GOOD }, { [FILE]: BAD }],
    ['a new file', {}, { [FILE]: BAD }],
    ['a file that prettier cannot read now', { [FILE]: BAD }, { [FILE]: 'export const = ;\n' }],
  ] as Array<[string, Record<string, string>, Record<string, string>]>)(
    '%s fails',
    async (_label, base, change) => {
      expect(await check(repo(base, change), [FILE])).toMatchObject({ ok: false, errorCount: 1 });
    },
    60_000,
  );

  test('only the file the change broke is named when both kinds are there', async () => {
    const old = `${SUB}/src/old.ts`;
    const dir = repo({ [FILE]: GOOD, [old]: BAD }, { [FILE]: BAD, [old]: `${BAD}// x\n` });
    const result = await check(dir, [FILE, old]);
    expect(result).toMatchObject({ ok: false, errorCount: 1 });
    expect(result?.details.split('変更前から')[0]).toContain('a b.ts');
    expect(result?.details.split('変更前から')[0]).not.toContain('old.ts');
  }, 60_000);

  test('an old file still fails where the project checks formatting in a script', async () => {
    const scripts = { 'format:check': 'prettier --check src' };
    const dir = repo({ [FILE]: BAD }, { [FILE]: `${BAD}// x\n` }, scripts);
    expect(await check(dir, [FILE])).toMatchObject({ ok: false, errorCount: 1 });
  }, 60_000);

  test('an old file still fails where a CI workflow checks formatting', async () => {
    const ci = { '.github/workflows/ci.yml': 'steps:\n  - run: npx prettier --check .\n' };
    const dir = repo({ [FILE]: BAD, ...ci }, { [FILE]: `${BAD}// x\n` });
    expect(await check(dir, [FILE])).toMatchObject({ ok: false, errorCount: 1 });
  }, 60_000);

  test('a base that cannot be read excuses nothing', async () => {
    const dir = repo({ [FILE]: BAD }, { [FILE]: `${BAD}// x\n` });
    rmSync(join(dir, '.git'), { recursive: true, force: true });
    expect(await check(dir, [FILE])).toMatchObject({ ok: false, errorCount: 1 });
  }, 60_000);
});
