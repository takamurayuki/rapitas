/**
 * content-snapshot.test
 *
 * Runs against throw-away git repositories: a self-verification stays fresh while
 * the task's files hold the verified bytes, committed or not. The job goes through
 * the real store and the real summary, so a dropped field shows up here.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface StoredEvent {
  eventType: string;
  correlationId?: string;
  payload: unknown;
}
let events: StoredEvent[] = [];
mock.module('../../../memory/timeline', () => ({
  // Round-trips through JSON like the real column does.
  appendEvent: async (e: StoredEvent) => {
    events.push({ ...e, payload: JSON.parse(JSON.stringify(e.payload)) });
    return { id: events.length };
  },
  queryEvents: async (o: { correlationId?: string }) => {
    const found = events.filter((e) => e.correlationId === o.correlationId);
    return { events: found, total: found.length, limit: 200, offset: 0 };
  },
  deleteEvents: async () => 0,
}));

const { captureContentSnapshot, hashPaths, isContentChanged } = await import('./content-snapshot');
const { recordJobStart, getLatestJob } = await import('../../verification-job-store');
const { buildImplementationSummary } = await import('../build-summary');
const { readWorktreeChanges } = await import('../worktree-changes');

let repo: string;
// `env` is passed explicitly so the override removed below also applies here.
const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: repo, env: process.env }).toString().trim();
const write = (name: string, content: string) => writeFileSync(join(repo, name), content);
const commitAll = (message: string) => {
  git('add', '-A');
  git('commit', '-q', '-m', message);
};
const read = (name: string) => readFileSync(join(repo, name), 'utf8');
/** A clean filter that drops `#strip` lines, so filtered and raw content differ. */
const defineStripFilter = () => git('config', 'filter.strip.clean', 'sed -e /^#strip/d');

// Agent shells force core.autocrlf through GIT_CONFIG_*, which outranks the repository
// config; without removing it the autocrlf case would silently test nothing.
const forcedGitConfig = process.env.GIT_CONFIG_COUNT;
beforeAll(() => {
  delete process.env.GIT_CONFIG_COUNT;
});
afterAll(() => {
  if (forcedGitConfig !== undefined) process.env.GIT_CONFIG_COUNT = forcedGitConfig;
});

beforeEach(() => {
  events = [];
  repo = mkdtempSync(join(tmpdir(), 'content-snapshot-'));
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'core.autocrlf', 'false');
  git('checkout', '-q', '-b', 'develop');
  write('task.txt', '1\n2\n3\n4\n5\n6\n7\n8\n9\n');
  write('other.txt', 'o\n');
  write('gone.txt', 'g\n');
  commitAll('initial');
  git('checkout', '-q', '-b', 'feature/task');
}, 30_000);

afterEach(async () => {
  // A timed-out capture keeps git running in the directory for a moment, which
  // locks it on Windows; Bun's rmSync does not retry that by itself.
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(repo, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= 40) throw err;
      await Bun.sleep(250);
    }
  }
}, 30_000);

/** The task's uncommitted work at the time of the self-verification. */
function editTask() {
  write('task.txt', '1 task\n2\n3\n4\n5\n6\n7\n8\n9\n');
  write('日本語 ファイル.txt', 'あ\n');
  unlinkSync(join(repo, 'gone.txt'));
}

/** Records a job the way the runner does: snapshot, HEAD, then the start event. */
async function recordSelfVerification() {
  const contentSnapshot = await captureContentSnapshot(repo, null);
  await recordJobStart(1, 'run-1', 'fp', {
    operation: 'test',
    worktreePath: repo,
    revision: git('rev-parse', 'HEAD'),
    contentSnapshot,
  });
  return contentSnapshot;
}

async function staleNow(): Promise<boolean | null | undefined> {
  const summary = await buildImplementationSummary(1, {
    findWorktree: async () => ({ worktreePath: repo, branchName: 'feature/task' }),
    isWorktreeRoot: async () => true,
    preferredBaseBranch: async () => null,
    readWorktree: (path, preferredBaseBranch) => readWorktreeChanges(path, { preferredBaseBranch }),
    hashContent: hashPaths,
    readPlan: async () => null,
    findPullRequest: async () => null,
    readPrFiles: async () => [],
    readPrCommits: async () => [],
    readCiStatus: async () => 'unknown' as const,
    latestJob: getLatestJob,
    recordedCommits: async () => [],
    implementerRuns: async () => ({ ran: true, windows: [] }),
    conflictWork: async () => null,
  });
  return summary.verification?.stale;
}

/** Advances develop with one change, then merges it into the task branch. */
function mergeFromDevelop(file: string, content: string) {
  git('checkout', '-q', 'develop');
  write(file, content);
  commitAll('develop work');
  git('checkout', '-q', 'feature/task');
  git('merge', '-q', '--no-edit', 'develop');
}

describe('self-verification freshness on a real repository', () => {
  test('stays fresh after committing the verified content, and goes stale on a further change', async () => {
    editTask();
    const recorded = await recordSelfVerification();
    expect(Object.keys(recorded ?? {}).sort()).toEqual(
      ['gone.txt', 'task.txt', '日本語 ファイル.txt'].sort(),
    );
    expect(recorded?.['gone.txt']).toBe('deleted');
    expect(await staleNow()).toBe(false);

    const before = git('rev-parse', 'HEAD');
    commitAll('implementation');
    expect(git('rev-parse', 'HEAD')).not.toBe(before);
    expect(await staleNow()).toBe(false);

    write('task.txt', 'changed again\n');
    commitAll('repair');
    expect(await staleNow()).toBe(true);
  }, 60_000);

  const cases: [string, () => void, boolean][] = [
    ['an uncommitted edit of a recorded file', () => write('task.txt', 'edited\n'), true],
    ['an uncommitted edit of another tracked file', () => write('other.txt', 'edited\n'), true],
    ['a new untracked file', () => write('new.txt', 'n\n'), true],
    [
      'a new committed file',
      () => {
        write('new.txt', 'n\n');
        commitAll('add new');
      },
      true,
    ],
    ['a deleted file brought back', () => write('gone.txt', 'g\n'), true],
    [
      'a develop merge touching only files the task did not change',
      () => {
        commitAll('implementation');
        mergeFromDevelop('other.txt', 'from develop\n');
      },
      false,
    ],
    [
      'a develop merge changing the content of a task file',
      () => {
        commitAll('implementation');
        mergeFromDevelop('task.txt', '1\n2\n3\n4\n5\n6\n7\n8\n9 develop\n');
      },
      true,
    ],
    [
      'develop absorbing the task changes, which empties the change list',
      () => {
        commitAll('implementation');
        git('branch', '-f', 'develop', 'HEAD');
      },
      false,
    ],
  ];

  test.each(cases)(
    'after %s',
    async (_name, act, expected) => {
      editTask();
      await recordSelfVerification();
      act();
      expect(await staleNow()).toBe(expected);
    },
    60_000,
  );

  test('under core.autocrlf=true: fresh after a commit, stale once checkout rewrites bytes', async () => {
    git('config', 'core.autocrlf', 'true');
    write('task.txt', 'x\r\ny\r\n');
    write('lf-new.txt', 'a\nb\n');
    await recordSelfVerification();
    commitAll('implementation');
    expect(await staleNow()).toBe(false);

    unlinkSync(join(repo, 'lf-new.txt'));
    git('checkout', '--', 'lf-new.txt');
    expect(read('lf-new.txt')).toBe('a\r\nb\r\n');
    expect(await staleNow()).toBe(true);
  }, 60_000);

  test('is stale after an edit that a clean filter would erase', async () => {
    defineStripFilter();
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    write('.git/info/attributes', 'task.txt filter=strip\n');
    editTask();
    await recordSelfVerification();
    write('task.txt', `${read('task.txt')}#strip changed\n`);

    expect(await staleNow()).toBe(true);
  }, 60_000);

  const attributeMerges: [string, string, string][] = [
    // CRLF bytes: only then does `text` change what git would store.
    ['line-ending', '1 task\r\n2\r\n', 'task.txt text eol=crlf\n'],
    ['clean-filter', '1 task\n#strip kept\n', 'task.txt filter=strip\n'],
  ];

  test.each(attributeMerges)(
    'stays fresh after a develop merge that only changes the %s attribute',
    async (_name, content, attributes) => {
      defineStripFilter();
      editTask();
      write('task.txt', content);
      await recordSelfVerification();
      commitAll('implementation');
      git('checkout', '-q', 'develop');
      write('.gitattributes', attributes);
      // Only the attributes file: `add -A` would renormalize and make the merge conflict.
      git('add', '.gitattributes');
      git('commit', '-q', '-m', 'develop attributes');
      git('checkout', '-q', 'feature/task');
      git('merge', '-q', '--no-edit', 'develop');

      expect(read('task.txt')).toBe(content);
      expect(await staleNow()).toBe(false);
    },
    60_000,
  );
});

describe('captureContentSnapshot', () => {
  test('records an empty snapshot when nothing changed, and a later file is stale', async () => {
    expect(await recordSelfVerification()).toEqual({});
    expect(await staleNow()).toBe(false);

    write('new.txt', 'n\n');
    expect(await staleNow()).toBe(true);
  }, 60_000);

  test('hashes more files than one git call takes', async () => {
    for (let i = 0; i < 51; i++) write(`n${i}.txt`, `${i}\n`);

    const snapshot = await captureContentSnapshot(repo, null);

    expect(Object.keys(snapshot ?? {})).toHaveLength(51);
    expect(snapshot?.['n50.txt']).toBe(git('hash-object', '--no-filters', 'n50.txt'));
  }, 60_000);

  test('records up to 500 files and nothing past that', async () => {
    for (let i = 0; i < 500; i++) write(`n${i}.txt`, 'x\n');
    expect(Object.keys((await captureContentSnapshot(repo, null)) ?? {})).toHaveLength(500);

    write('n500.txt', 'x\n');
    expect(await captureContentSnapshot(repo, null)).toBeNull();
  }, 120_000);

  test('returns null instead of throwing when the change list or time runs out', async () => {
    git('branch', '-m', 'develop', 'unrelated-name');
    write('task.txt', 'changed\n');
    expect(await captureContentSnapshot(repo, null)).toBeNull();

    git('branch', '-m', 'unrelated-name', 'develop');
    expect(await captureContentSnapshot(repo, null, { timeoutMs: 0 })).toBeNull();
  }, 60_000);

  test('refuses anything but a regular file, so no partial record is made', async () => {
    mkdirSync(join(repo, 'dir'));

    await expect(hashPaths(repo, ['task.txt', 'dir'])).rejects.toThrow();
    expect(await hashPaths(repo, ['absent.txt', 'task.txt/under-a-file'])).toEqual({
      'absent.txt': 'deleted',
      'task.txt/under-a-file': 'deleted',
    });
    expect(await hashPaths(repo, [])).toEqual({});
  }, 30_000);
});

describe('isContentChanged', () => {
  test('is false only when every recorded value is confirmed and no path was added', () => {
    const recorded = { a: '1', b: 'deleted' };
    const judge = (changedPaths: string[], hashes: Record<string, string>) =>
      isContentChanged(recorded, { changedPaths, hashes });

    expect(judge(['a', 'b'], { a: '1', b: 'deleted' })).toBe(false);
    expect(judge(['a', 'b', 'c'], { a: '1', b: 'deleted' })).toBe(true);
    expect(judge(['constructor'], { a: '1', b: 'deleted' })).toBe(true);
    expect(judge([], { a: '2' })).toBe(true);
    expect(judge(['a'], { a: '1' })).toBeNull();
  });
});
