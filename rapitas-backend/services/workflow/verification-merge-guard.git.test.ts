/**
 * verification-merge-guard.git.test
 *
 * Boundary table of the uncommitted-merge detector on temporary git
 * repositories: in-progress merge, leftover merged content, own large changes,
 * thresholds, and read failures that must never stop a measurement.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inspectUncommittedMerge } from './verification-merge-guard';

// Each case builds a real repository; Windows needs more than the 5s default.
setDefaultTimeout(60_000);

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const write = (cwd: string, path: string, body: string) => {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), body);
};

const names = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${prefix}${i}.txt`);

const commitAll = (cwd: string, message: string) => {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', message);
};

/** A `task` branch behind an `origin/develop` that added and deleted files. */
function repoBehindDevelop(options: { added?: string[]; deleted?: string[] } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'verify-guard-'));
  roots.push(dir);
  git(dir, 'init', '-q', '-b', 'develop');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'core.autocrlf', 'false');
  write(dir, 'seed.txt', 'seed\n');
  for (const path of options.deleted ?? []) write(dir, path, `old ${path}\n`);
  commitAll(dir, 'seed');
  git(dir, 'branch', 'task');
  for (const path of options.added ?? names('incoming', 20)) write(dir, path, `new ${path}\n`);
  for (const path of options.deleted ?? []) rmSync(join(dir, path));
  commitAll(dir, 'develop moved');
  git(dir, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
  git(dir, 'checkout', '-q', 'task');
  return dir;
}

/** The merge result left in the working tree with no merge state (task 1732). */
function leaveMergeUncommitted(dir: string): string {
  git(dir, 'merge', '--no-commit', '--no-ff', 'origin/develop');
  rmSync(join(dir, '.git', 'MERGE_HEAD'));
  return dir;
}

const inspect = (dir: string, preferred: string | null = 'develop') =>
  inspectUncommittedMerge(dir, preferred);

describe('MERGE_HEAD', () => {
  test('取り込み途中は拒否する', async () => {
    const dir = repoBehindDevelop({ added: ['one.txt'] });
    git(dir, 'merge', '--no-commit', '--no-ff', 'origin/develop');
    const { refusal, changedFileCount } = await inspect(dir);
    expect(refusal).toContain('MERGE_HEAD');
    expect(refusal).toContain('git commit');
    expect(refusal).not.toContain('衝突');
    expect(changedFileCount).toBe(1);
  });

  test('衝突中は解決の手順を返す', async () => {
    const dir = repoBehindDevelop({ added: ['same.txt'] });
    write(dir, 'same.txt', 'task side\n');
    commitAll(dir, 'task edit');
    expect(() => git(dir, 'merge', 'origin/develop')).toThrow();
    const { refusal } = await inspect(dir);
    expect(refusal).toContain('衝突が 1 件');
    expect(refusal).toContain('git add');
    expect(refusal).toContain('git commit');
  });
});

describe('leftover merged content', () => {
  test('コミット済みの取り込みは測定する', async () => {
    const dir = repoBehindDevelop();
    git(dir, 'merge', '--no-edit', '--no-ff', 'origin/develop');
    write(dir, 'seed.txt', 'edited\n');
    expect((await inspect(dir)).refusal).toBeNull();
  });

  test('自分の大量の変更は取り込みと判定しない', async () => {
    const dir = repoBehindDevelop();
    for (const path of names('mine', 60)) write(dir, path, 'my change\n');
    expect(await inspect(dir)).toEqual({ changedFileCount: 60, refusal: null });
  });

  test('未コミットが無ければ測定する', async () => {
    const dir = repoBehindDevelop();
    expect(await inspect(dir)).toEqual({ changedFileCount: 0, refusal: null });
  });

  test('一致件数の下限', async () => {
    const nine = leaveMergeUncommitted(repoBehindDevelop({ added: names('in', 9) }));
    expect((await inspect(nine)).refusal).toBeNull();
    const ten = leaveMergeUncommitted(repoBehindDevelop({ added: names('in', 10) }));
    const { refusal } = await inspect(ten);
    expect(refusal).toContain('未コミット 10 件のうち 10 件');
    expect(refusal).toContain('git add -A');
    expect(refusal).toContain('git merge origin/develop');
  });

  test('半数の境界', async () => {
    const half = leaveMergeUncommitted(repoBehindDevelop({ added: names('in', 12) }));
    for (const path of names('mine', 12)) write(half, path, 'my change\n');
    expect((await inspect(half)).refusal).toContain('未コミット 24 件のうち 12 件');
    write(half, 'one-more.txt', 'my change\n');
    expect((await inspect(half)).refusal).toBeNull();
  });

  test('取り込み後に内容を変えたファイルは一致に数えない', async () => {
    const dir = leaveMergeUncommitted(repoBehindDevelop({ added: names('in', 10) }));
    write(dir, 'in0.txt', 'changed after the merge\n');
    expect((await inspect(dir)).refusal).toBeNull();
  });

  test('未追跡と削除の取り込みを数える', async () => {
    const dir = leaveMergeUncommitted(
      repoBehindDevelop({ added: names('in', 5), deleted: names('gone', 5) }),
    );
    // Drop the index so the additions are untracked and the deletions unstaged.
    git(dir, 'reset', '-q');
    expect(git(dir, 'ls-files', '--others', '--exclude-standard').split('\n')).toHaveLength(5);
    expect((await inspect(dir)).refusal).toContain('未コミット 10 件のうち 10 件');
  });

  test('日本語と角括弧のパスを照合する', async () => {
    const added = [...names('日本語の記録 ', 5), ...names('app/[id]/page', 5)];
    const dir = leaveMergeUncommitted(repoBehindDevelop({ added }));
    expect((await inspect(dir)).refusal).toContain('10 件のうち 10 件');
  });

  test('autocrlf でも一致する', async () => {
    const dir = leaveMergeUncommitted(repoBehindDevelop({ added: names('in', 10) }));
    // What a Windows checkout holds: CRLF on disk, LF in the tree of origin/develop.
    // Set by attribute, not core.autocrlf: GIT_CONFIG_* in the environment overrides config.
    write(dir, '.git/info/attributes', '*.txt text eol=crlf\n');
    for (const path of names('in', 10)) write(dir, path, `new ${path}\r\n`);
    expect(git(dir, 'hash-object', '--no-filters', 'in0.txt')).not.toBe(
      git(dir, 'rev-parse', 'origin/develop:in0.txt'),
    );
    expect((await inspect(dir)).refusal).toContain('10 件のうち 10 件');
  });

  test('オプションに見える基準ブランチ名は使わない', async () => {
    const dir = leaveMergeUncommitted(repoBehindDevelop({ added: names('in', 10) }));
    expect((await inspect(dir, '--output=x')).refusal).toContain('git merge origin/develop');
  });
});

describe('reads that fail never stop the measurement', () => {
  const recorder = () => {
    const messages: string[] = [];
    return { messages, warn: (_o: object, message: string) => void messages.push(message) };
  };

  test('git の失敗は測定を止めず記録する', async () => {
    const { messages, warn } = recorder();
    const result = await inspectUncommittedMerge('.', 'develop', {
      warn,
      git: async () => {
        throw new Error('git is broken');
      },
    });
    expect(result).toEqual({ changedFileCount: null, refusal: null });
    expect(messages.length).toBeGreaterThan(0);
  });

  test('内容の照合の失敗は件数を残して測定する', async () => {
    const dir = leaveMergeUncommitted(repoBehindDevelop({ added: names('in', 10) }));
    const { messages, warn } = recorder();
    const result = await inspectUncommittedMerge(dir, 'develop', {
      warn,
      git: async (args, cwd) => {
        if (args.includes('hash-object')) throw new Error('hash failed');
        return git(cwd, ...args);
      },
    });
    expect(result).toEqual({ changedFileCount: 10, refusal: null });
    expect(messages).toHaveLength(1);
  });

  test('基準の ref が無ければ測定する', async () => {
    const dir = leaveMergeUncommitted(repoBehindDevelop({ added: names('in', 10) }));
    git(dir, 'update-ref', '-d', 'refs/remotes/origin/develop');
    git(dir, 'branch', '-qD', 'develop');
    const { messages, warn } = recorder();
    const result = await inspectUncommittedMerge(dir, 'develop', { warn });
    expect(result).toEqual({ changedFileCount: null, refusal: null });
    expect(messages).toHaveLength(1);
  });

  test('判定の時間切れは測定する', async () => {
    const { messages, warn } = recorder();
    const result = await inspectUncommittedMerge('.', 'develop', {
      warn,
      timeoutMs: 50,
      git: () => new Promise<string>(() => {}),
    });
    expect(result).toEqual({ changedFileCount: null, refusal: null });
    expect(messages.length).toBeGreaterThan(0);
  });
});
