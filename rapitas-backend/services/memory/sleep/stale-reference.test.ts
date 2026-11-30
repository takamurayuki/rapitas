/**
 * stale-reference テスト
 *
 * Runs the stale-reference stage against a real temporary git repository
 * (one commit on `develop` containing src/a.ts with `fooBar`): references that
 * still exist leave an entry alone, a missing file or function marks it
 * `stale` with the name as its reason and moves an active entry to dormant, a
 * repository without the ref and an entry without a theme are not judged, and
 * a mark is lifted once the references exist again.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createFakeSleepDb } from './fake-sleep-db.test-support';
import { extractReferences } from './stale-reference-extract';
import { runStaleReferenceCheck } from './stale-reference';

const NOW = new Date('2026-11-30T01:00:00Z');
let root = '';
let repo = '';
let bare = '';

function git(cwd: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd,
    stdio: 'pipe',
  });
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'stale-ref-'));
  repo = join(root, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'src', 'a.ts'), 'export function fooBar() {}\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  // Name the branch explicitly: the default branch name differs between installs.
  git(repo, 'branch', '-M', 'develop');
  // A repository whose only branch is not `develop`.
  bare = join(root, 'other');
  mkdirSync(bare);
  git(bare, 'init', '-q');
  writeFileSync(join(bare, 'x.md'), 'x\n');
  git(bare, 'add', '.');
  git(bare, 'commit', '-q', '-m', 'init');
  git(bare, 'branch', '-M', 'trunk');
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const fake = createFakeSleepDb(NOW);
  const t = fake.tables;
  t.theme.insert({ id: 1, workingDirectory: repo, defaultBranch: 'develop' });
  t.theme.insert({ id: 2, workingDirectory: bare, defaultBranch: 'develop' });
  const entry = (id: number, content: string, extra: Record<string, unknown> = {}) =>
    t.knowledgeEntry.insert({
      id,
      sourceType: 'agent_execution',
      title: `K${id}`,
      content,
      contentHash: `h${id}`,
      themeId: 1,
      decayScore: 0.9,
      ...extra,
    });
  const run = () =>
    runStaleReferenceCheck({
      db: fake.db,
      now: NOW,
      deadline: Date.now() + 600_000,
      cursor: 0,
      maxEntries: 300,
    });
  const get = (id: number) => t.knowledgeEntry.rows.find((r) => r.id === id);
  return { t, entry, run, get };
}

describe('runStaleReferenceCheck (temporary git repository)', () => {
  test('(a) references that exist leave the entry unmarked', async () => {
    const s = setup();
    s.entry(1, '`src/a.ts:12` の `fooBar()` を使う');
    const res = await s.run();
    expect(res.checked).toBe(1);
    expect(res.marked).toBe(0);
    expect(s.get(1)?.validationStatus).toBe('pending');
  });

  test('(b) a missing file marks stale with the reason and moves active to dormant', async () => {
    const s = setup();
    s.entry(2, 'src/gone.ts と src/a.ts を見る');
    await s.run();
    const e = s.get(2);
    expect(e?.validationStatus).toBe('stale');
    expect(String(e?.validationMethod)).toContain('src/gone.ts');
    expect(String(e?.validationMethod)).not.toContain('src/a.ts');
    expect(e?.forgettingStage).toBe('dormant');
    expect(e?.decayScore as number).toBeLessThanOrEqual(0.49);
  });

  test('(c) a missing function marks stale', async () => {
    const s = setup();
    s.entry(3, '`missingFn()` を呼ぶ');
    await s.run();
    expect(s.get(3)?.validationStatus).toBe('stale');
    expect(String(s.get(3)?.validationMethod)).toContain('missingFn()');
  });

  test('(d) a repository without the develop ref is not judged', async () => {
    const s = setup();
    s.entry(4, 'src/gone.ts', { themeId: 2 });
    const res = await s.run();
    expect(res.skippedTheme).toBe(1);
    expect(s.get(4)?.validationStatus).toBe('pending');
  });

  test('(e) an entry without a theme is out of scope', async () => {
    const s = setup();
    s.entry(5, 'src/gone.ts', { themeId: null });
    const res = await s.run();
    expect(res.checked).toBe(0);
    expect(s.get(5)?.validationStatus).toBe('pending');
  });

  test('(f) a stale entry whose references exist again goes back to pending', async () => {
    const s = setup();
    s.entry(6, '`fooBar()` in src/a.ts', {
      validationStatus: 'stale',
      validationMethod: 'stale_ref: src/a.ts',
      forgettingStage: 'dormant',
    });
    const res = await s.run();
    expect(res.cleared).toBe(1);
    expect(s.get(6)?.validationStatus).toBe('pending');
    expect(s.get(6)?.validationMethod).toBeNull();
  });

  test('an entry edited since it was read is not marked (contentHash guard)', async () => {
    const s = setup();
    s.entry(7, 'src/gone.ts');
    const original = s.t.knowledgeEntry.findMany.bind(s.t.knowledgeEntry);
    s.t.knowledgeEntry.findMany = async (args) => {
      const rows = await original(args);
      const live = s.get(7);
      if (live) live.contentHash = 'edited';
      return rows;
    };
    const res = await s.run();
    expect(res.marked).toBe(0);
    expect(s.get(7)?.validationStatus).toBe('pending');
  });

  test('rejected entries and other features’ rows are not checked', async () => {
    const s = setup();
    s.entry(8, 'src/gone.ts', { validationStatus: 'rejected' });
    s.entry(9, 'src/gone.ts', { sourceType: 'concern' });
    const res = await s.run();
    expect(res.checked).toBe(0);
  });
});

describe('extractReferences', () => {
  test('keeps repository paths and backticked calls, drops URLs and plain words', () => {
    const r = extractReferences(
      'see https://example.com/a/b.md, /c/abs/x.ts, ./src/c.tsx:3 and `doThing()` but not `run()` or foo()',
    );
    expect(r.paths).toEqual(['src/c.tsx']);
    expect(r.functions).toEqual(['doThing']);
  });
});
