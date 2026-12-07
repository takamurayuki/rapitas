/**
 * classify tests — conflict file typing, the transition-metadata record and
 * the re-run entry predicate. The git cases use a real temporary repository
 * (no mocked git) and call the collector in the clean state that follows
 * `merge --abort`.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildConflictRecord,
  classifyConflicts,
  collectConflictFacts,
  conflictRecordFrom,
  conflictRecordMetadata,
  shouldResolveConflictsFirst,
  type ConflictFacts,
} from './classify';

const f = (
  path: string,
  upstream: ConflictFacts['upstream'],
  taskSide: ConflictFacts['taskSide'],
): ConflictFacts => ({ path, upstream, taskSide });

describe('classifyConflicts', () => {
  test.each([
    ['upstream deleted', f('a.ts', 'deleted', 'modified'), 'moved_or_split'],
    ['upstream renamed', f('a.ts', 'renamed', 'modified'), 'moved_or_split'],
    ['both modified', f('a.ts', 'modified', 'modified'), 'both_modified'],
    [
      'gate list file',
      f('rapitas-backend/scripts/ci-gate-tests.txt', 'modified', 'modified'),
      'list_file',
    ],
    ['other *-tests.txt list', f('x/unit-tests.txt', 'modified', 'modified'), 'list_file'],
    ['unknown facts', f('a.ts', 'unknown', 'unknown'), 'other'],
    ['only upstream modified', f('a.ts', 'modified', 'unknown'), 'other'],
  ] as const)('%s', (_n, facts, type) => {
    const rec = classifyConflicts('develop', [facts]);
    expect(rec?.files).toEqual([{ path: facts.path, type }]);
    expect(rec?.types).toEqual([type]);
    expect(rec?.nextEntry).toBe('resolve_conflicts_first');
  });

  test('mixed types are listed once each, per-file types kept', () => {
    const rec = classifyConflicts('develop', [
      f('a.ts', 'renamed', 'modified'),
      f('b.ts', 'renamed', 'modified'),
      f('c.ts', 'modified', 'modified'),
    ]);
    expect(rec?.types).toEqual(['moved_or_split', 'both_modified']);
    expect(rec?.files).toHaveLength(3);
  });

  test('empty conflict list yields no record', () => {
    expect(classifyConflicts('develop', [])).toBeNull();
  });

  test('buildConflictRecord marks unknown facts as other', () => {
    const rec = buildConflictRecord('develop', ['x.ts']);
    expect(rec?.files).toEqual([{ path: 'x.ts', type: 'other' }]);
    expect(buildConflictRecord('develop', [])).toBeNull();
  });
});

describe('conflictRecordFrom / shouldResolveConflictsFirst', () => {
  const rec = classifyConflicts('develop', [f('a.ts', 'renamed', 'modified')])!;

  test('round-trips a valid record, directly or inside a base-sync result', () => {
    expect(conflictRecordFrom(rec)).toEqual(rec);
    expect(conflictRecordFrom({ status: 'conflict_unresolved', conflictRecord: rec })).toEqual(rec);
  });

  test.each([
    ['null', null],
    ['string', 'x'],
    ['version mismatch', { ...rec, version: 2 }],
    ['files wrong type', { ...rec, files: 'a.ts' }],
    ['file entry wrong type', { ...rec, files: [{ path: 'a.ts', type: 'bogus' }] }],
    ['missing nextEntry', { ...rec, nextEntry: undefined }],
    ['missing baseBranch', { ...rec, baseBranch: 3 }],
  ])('rejects %s', (_n, value) => {
    expect(conflictRecordFrom(value)).toBeNull();
  });

  test('metadata helper omits the key when there is no record', () => {
    expect(conflictRecordMetadata(undefined)).toEqual({});
    expect('conflictRecord' in conflictRecordMetadata({ status: 'clean' })).toBe(false);
    expect(conflictRecordMetadata({ conflictRecord: rec })).toEqual({ conflictRecord: rec });
  });

  test('the re-run entry runs the conflict stage first only for a valid record', () => {
    expect(shouldResolveConflictsFirst({ conflictRecord: rec })).toBe(true);
    expect(shouldResolveConflictsFirst({ conflictRecord: { ...rec, version: 9 } })).toBe(false);
    expect(shouldResolveConflictsFirst({})).toBe(false);
    expect(shouldResolveConflictsFirst(null)).toBe(false);
    expect(shouldResolveConflictsFirst(undefined)).toBe(false);
  });
});

describe('collectConflictFacts (real git)', () => {
  const root = mkdtempSync(join(tmpdir(), 'classify-git-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
  const write = (p: string, body: string) => {
    mkdirSync(join(root, p, '..'), { recursive: true });
    writeFileSync(join(root, p), body);
  };
  const runGit = async (args: string[], cwd: string) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  test('rename, delete and both-modified files get the right facts and types', async () => {
    git('init', '-q', '-b', 'work');
    const big = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    write('svc/big.ts', big);
    write('svc/gone.ts', `${big}\ngone`);
    write('svc/both.ts', `${big}\nboth`);
    write('scripts/ci-gate-tests.txt', 'a\nb\n');
    write('svc/日本語.ts', `${big}\njp`);
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'up');
    mkdirSync(join(root, 'svc/big'), { recursive: true });
    git('mv', 'svc/big.ts', 'svc/big/part.ts');
    git('rm', '-q', 'svc/gone.ts');
    write('svc/both.ts', `${big}\nboth upstream`);
    write('scripts/ci-gate-tests.txt', 'a\nb\nup\n');
    git('mv', 'svc/日本語.ts', 'svc/jp.ts');
    git('add', '-A');
    git('commit', '-q', '-m', 'upstream');
    git('update-ref', 'refs/remotes/origin/develop', 'HEAD');
    git('checkout', '-q', 'work');
    write('svc/big.ts', `${big}\ntask`);
    write('svc/gone.ts', `${big}\ngone task`);
    write('svc/both.ts', `${big}\nboth task`);
    write('scripts/ci-gate-tests.txt', 'a\nb\ntask\n');
    write('svc/日本語.ts', `${big}\njp task`);
    git('add', '-A');
    git('commit', '-q', '-m', 'task');

    const paths = [
      'svc/big.ts',
      'svc/gone.ts',
      'svc/both.ts',
      'scripts/ci-gate-tests.txt',
      'svc/日本語.ts',
    ];
    const facts = await collectConflictFacts({
      gitCwd: root,
      baseBranch: 'develop',
      paths,
      runGit,
    });
    expect(facts).toEqual([
      f('svc/big.ts', 'renamed', 'modified'),
      f('svc/gone.ts', 'deleted', 'modified'),
      f('svc/both.ts', 'modified', 'modified'),
      f('scripts/ci-gate-tests.txt', 'modified', 'modified'),
      f('svc/日本語.ts', 'renamed', 'modified'),
    ]);
    const rec = classifyConflicts('develop', facts);
    expect(rec?.files.map((x) => x.type)).toEqual([
      'moved_or_split',
      'moved_or_split',
      'both_modified',
      'list_file',
      'moved_or_split',
    ]);
  });

  test('a git failure yields unknown facts instead of throwing', async () => {
    const facts = await collectConflictFacts({
      gitCwd: root,
      baseBranch: 'develop',
      paths: ['x.ts'],
      runGit: async () => {
        throw new Error('boom');
      },
    });
    expect(facts).toEqual([f('x.ts', 'unknown', 'unknown')]);
  });

  test('a missing base ref yields unknown facts (real git failure)', async () => {
    const facts = await collectConflictFacts({
      gitCwd: root,
      baseBranch: 'no-such-branch',
      paths: ['svc/both.ts'],
      runGit,
    });
    expect(facts).toEqual([f('svc/both.ts', 'unknown', 'unknown')]);
  });
});
