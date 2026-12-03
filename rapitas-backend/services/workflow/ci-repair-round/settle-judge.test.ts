/**
 * ci-repair-round / settle-judge tests (task 1747, acceptance 1)
 *
 * Pins the case table that decides whether an open CI-repair round may be
 * closed (U1-U13), and the git classification of the PR head against the
 * verified commit on real temporary repositories (G1-G7). Never touches
 * GitHub or the running backend.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { judgeSettle, pickVerifiedHead, type SettleInput, type VerifiedRow } from './settle-judge';
import { INVALIDATING_CAUSES } from './head-unchanged';
import { classifyHead, parseSettleGates, readWorktree } from './settle-git';
import { cleanupRepos, cloneRepo, commitAhead, dirty, makeRepo } from './head-unchanged.fixture';

const V = 'a'.repeat(40);
const M = 'b'.repeat(40);
const GATES = {
  required: ['Lint Code', 'Secret scanning'],
  conditional: ['Build (ubuntu-latest)'],
};
const green = [
  { name: 'Lint Code', bucket: 'pass' },
  { name: 'Secret scanning', bucket: 'skipping' },
  { name: 'Advisory', bucket: 'fail' },
];

function input(over: Partial<SettleInput> = {}): SettleInput {
  return {
    task: {
      status: 'in-progress',
      workflowStatus: 'plan_approved',
      autoRunExcluded: false,
      haltReason: null,
      workflowDisabled: false,
    },
    activeWork: 0,
    inRound: true,
    verifiedHead: V,
    invalidatedBy: null,
    prHead: V,
    prHeadAfterChecks: V,
    checks: green,
    failedChecks: [],
    gates: GATES,
    relation: 'same',
    worktree: { ok: true },
    ...over,
  };
}

const reasonOf = (i: SettleInput) => {
  const d = judgeSettle(i);
  return d.settle ? 'settle' : d.reason;
};

describe('judgeSettle: case table', () => {
  const cases: Array<[string, Partial<SettleInput>, string]> = [
    ['U1 all required green, head is the verified commit', {}, 'settle'],
    [
      'U2 all required green, develop merged in only',
      { prHead: M, prHeadAfterChecks: M, relation: 'merge_only' },
      'settle',
    ],
    [
      'U3 task changes added on top',
      { prHead: M, prHeadAfterChecks: M, relation: 'task_changes' },
      'task_changes',
    ],
    [
      'U4 a required check failed',
      { checks: [...green.slice(1), { name: 'Lint Code', bucket: 'fail' }] },
      'required_not_green:Lint Code',
    ],
    [
      'U5 a required check pending',
      { checks: [green[1], { name: 'Lint Code', bucket: 'pending' }] },
      'required_not_green:Lint Code',
    ],
    [
      'U6 a required check not reported',
      { checks: [green[0]] },
      'required_missing:Secret scanning',
    ],
    [
      'U6b required reported twice, one red',
      { checks: [...green, { name: 'Lint Code', bucket: 'cancel' }] },
      'required_not_green:Lint Code',
    ],
    [
      'U7 a reported conditional failed',
      { checks: [...green, { name: 'Build (ubuntu-latest)', bucket: 'fail' }] },
      'conditional_not_green:Build (ubuntu-latest)',
    ],
    ['U8 conditional unreported, the rest green', {}, 'settle'],
    [
      'U8b reported conditional passed',
      { checks: [...green, { name: 'Build (ubuntu-latest)', bucket: 'pass' }] },
      'settle',
    ],
    ['U9 checks unreadable', { checks: null }, 'checks_unreadable'],
    ['U9b gates unreadable', { gates: null }, 'gates_unreadable'],
    [
      'U9c no checks reported at all (another repository)',
      { checks: [] },
      'required_missing:Lint Code',
    ],
    ['U10 PR head unreadable', { prHead: null }, 'pr_head_unreadable'],
    ['U10b head moved while checks were read', { prHeadAfterChecks: M }, 'head_moved_during_read'],
    ['U10c head unreadable after the checks', { prHeadAfterChecks: null }, 'pr_head_unreadable'],
    ['U11 verified commit unknown', { verifiedHead: null }, 'verified_head_unknown'],
    [
      'U11b verified record invalidated by a later fix',
      { invalidatedBy: 'fix_pushed' },
      'records_invalidated:fix_pushed',
    ],
    ['U12 blocked task', { task: { ...input().task!, status: 'blocked' } }, 'status_ineligible'],
    [
      'U12b plan_created is not eligible',
      { task: { ...input().task!, workflowStatus: 'plan_created' } },
      'status_ineligible',
    ],
    [
      'U12c excluded from auto-run',
      { task: { ...input().task!, autoRunExcluded: true } },
      'status_ineligible',
    ],
    ['U12d halted', { task: { ...input().task!, haltReason: 'budget' } }, 'status_ineligible'],
    ['U12e task missing', { task: null }, 'status_ineligible'],
    [
      'U12f verify_done is eligible',
      { task: { ...input().task!, workflowStatus: 'verify_done' } },
      'settle',
    ],
    [
      'U12g research_done is eligible',
      { task: { ...input().task!, workflowStatus: 'research_done' } },
      'settle',
    ],
    [
      'U12h in_progress is eligible',
      { task: { ...input().task!, workflowStatus: 'in_progress' } },
      'settle',
    ],
    ['U13 worktree dirty', { worktree: { ok: false, reason: 'worktree_dirty' } }, 'worktree_dirty'],
    [
      'U13b unpushed commits',
      { worktree: { ok: false, reason: 'unpushed_changes' } },
      'unpushed_changes',
    ],
    ['U13c worktree unreadable', { worktree: null }, 'worktree_unreadable'],
    ['agent running', { activeWork: 1 }, 'agent_active'],
    ['agent count unreadable', { activeWork: null }, 'agent_active'],
    ['round already closed', { inRound: false }, 'not_in_round'],
    ['round unreadable', { inRound: null }, 'not_in_round'],
    ['relation unreadable', { relation: 'unreadable' }, 'relation_unreadable'],
    ['relation not read', { relation: null }, 'relation_unreadable'],
  ];
  for (const [name, over, expected] of cases) {
    test(name, () => expect(reasonOf(input(over))).toBe(expected));
  }

  test('the first failed condition in plan order wins', () => {
    expect(reasonOf(input({ task: null, checks: null, relation: 'task_changes' }))).toBe(
      'status_ineligible',
    );
    expect(reasonOf(input({ checks: null, relation: 'task_changes' }))).toBe('checks_unreadable');
  });

  test('evidence lists the green required and conditional rows', () => {
    const d = judgeSettle(input({ prHead: M, prHeadAfterChecks: M, relation: 'merge_only' }));
    expect(d).toEqual({
      settle: true,
      evidence: {
        prHead: M,
        verifiedHead: V,
        relation: 'merge_only',
        required: ['Lint Code:pass', 'Secret scanning:skipping'],
        conditional: [],
      },
    });
  });
});

describe('pickVerifiedHead: records at the same instant (R1)', () => {
  const T = new Date(1_800_000_000_000);
  const later = new Date(T.getTime() + 1000);
  const pass = (id?: number): VerifiedRow => ({
    id,
    cause: 'verify_passed_awaiting_ci',
    createdAt: T,
    metadata: JSON.stringify({ publishedHead: V }),
  });
  const row = (cause: string, createdAt: Date, id?: number): VerifiedRow => ({
    id,
    cause,
    createdAt,
    metadata: '{}',
  });
  const pick = (rows: VerifiedRow[], commit: { metadata: string; createdAt: Date } | null = null) =>
    pickVerifiedHead(rows, commit, INVALIDATING_CAUSES);

  test('a verify_repair inserted after the pass in the same instant invalidates it', () => {
    const r = pick([pass(100), row('verify_repair', T, 101), row('ci_repair', later, 102)]);
    expect(r.invalidatedBy).toBe('verify_repair');
  });
  test('a same-instant row proven older by id does not invalidate', () => {
    const r = pick([row('file_saved:verify', T, 99), pass(100), row('ci_repair', later, 102)]);
    expect(r).toEqual({ head: V, source: 'published', invalidatedBy: null });
  });
  test('a same-instant row without ids cannot be ordered → invalidates', () => {
    const r = pick([pass(), row('verify_repair', T), row('ci_repair', later)]);
    expect(r.invalidatedBy).toBe('verify_repair');
  });
  test('auto-commit source: a same-instant transition cannot be ordered → invalidates', () => {
    const commit = { metadata: JSON.stringify({ hash: V }), createdAt: T };
    const r = pick([row('ci_repair_fix_pushed', T, 5), row('ci_repair', later, 6)], commit);
    expect(r).toMatchObject({ head: V, source: 'auto_commit', invalidatedBy: 'fix_pushed' });
  });
  test('the newest of two same-instant passes is the one ordered last by id', () => {
    const older = { ...pass(100), metadata: JSON.stringify({ publishedHead: M }) };
    const r = pick([pass(101), older, row('ci_repair', later, 102)]);
    expect(r.head).toBe(V);
  });
  test('a pass in the same instant as the repair is not before it → no verified head', () => {
    expect(pick([pass(100), row('ci_repair', T, 101)]).head).toBeNull();
  });
});

describe('parseSettleGates', () => {
  test('splits required and conditional, ignores advisory', () => {
    const text = JSON.stringify({
      checks: [
        { name: 'A', mode: 'required' },
        { name: 'B', mode: 'conditional' },
        { name: 'C', mode: 'advisory' },
      ],
    });
    expect(parseSettleGates(text)).toEqual({ required: ['A'], conditional: ['B'] });
  });
  test('unreadable definitions come back null', () => {
    expect(parseSettleGates(null)).toBeNull();
    expect(parseSettleGates('{')).toBeNull();
    expect(parseSettleGates('{"checks":{}}')).toBeNull();
    expect(parseSettleGates('{"checks":[{"name":"B","mode":"conditional"}]}')).toBeNull();
    expect(parseSettleGates('{"checks":[{"mode":"required"}]}')).toBeNull();
  });
  test('the committed quality-gates.json parses with required names', async () => {
    const { QUALITY_GATES_FILE } = await import('../quality-gates-definition');
    const { readFileSync } = await import('fs');
    const gates = parseSettleGates(readFileSync(QUALITY_GATES_FILE, 'utf8'));
    expect(gates?.required).toContain('Lint Code');
    expect(gates?.conditional.length).toBeGreaterThan(0);
  });
});

// ── Real git ───────────────────────────────────────────────────────────────

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commitFile(dir: string, file: string, body: string, msg: string): string {
  writeFileSync(join(dir, file), body);
  git(dir, 'add', file);
  git(dir, 'commit', '-q', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD');
}

/**
 * Origin with `develop` and `feat` (verified = feat's task commit), develop
 * moved on by one commit, and a worktree clone checked out on `feat`.
 */
function setup(developFile = 'd.txt', developBody = 'd\n') {
  const origin = makeRepo('develop');
  git(origin.dir, 'checkout', '-q', '-b', 'feat');
  const verified = commitFile(origin.dir, 't.txt', 't\n', 'task change');
  git(origin.dir, 'checkout', '-q', 'develop');
  commitFile(origin.dir, developFile, developBody, 'develop moves on');
  git(origin.dir, 'checkout', '-q', 'feat');
  const wt = cloneRepo(origin.dir);
  return { origin: origin.dir, verified, wt };
}

/** Real git on Windows takes seconds per repository. */
const GIT_TIMEOUT = 60_000;

const classify = (wt: string, verifiedHead: string, prHead: string) =>
  classifyHead(wt, { verifiedHead, prHead, branch: 'feat', baseBranch: 'develop' });

describe('classifyHead / readWorktree on real git', () => {
  afterAll(() => cleanupRepos());

  test(
    'G1 head equals the verified commit → same',
    async () => {
      const { verified, wt } = setup();
      expect((await classify(wt, verified, verified)).relation).toBe('same');
    },
    GIT_TIMEOUT,
  );

  test(
    'G2 develop merged in without conflict → merge_only',
    async () => {
      const { origin, verified, wt } = setup();
      git(origin, 'merge', '-q', '--no-edit', 'develop');
      const head = git(origin, 'rev-parse', 'HEAD');
      const r = await classify(wt, verified, head);
      expect(r).toEqual({ relation: 'merge_only', mergeCommits: [head] });
    },
    GIT_TIMEOUT,
  );

  test(
    'G3 a task commit after the merge → task_changes',
    async () => {
      const { origin, verified, wt } = setup();
      git(origin, 'merge', '-q', '--no-edit', 'develop');
      const head = commitFile(origin, 'u.txt', 'u\n', 'more task work');
      expect((await classify(wt, verified, head)).relation).toBe('task_changes');
    },
    GIT_TIMEOUT,
  );

  test(
    'G4 a clean merge with an unrelated change slipped in → task_changes',
    async () => {
      const { origin, verified, wt } = setup();
      git(origin, 'merge', '-q', '--no-commit', '--no-ff', 'develop');
      writeFileSync(join(origin, 'smuggled.txt'), 'x\n');
      git(origin, 'add', 'smuggled.txt');
      git(origin, 'commit', '-q', '--no-edit');
      const head = git(origin, 'rev-parse', 'HEAD');
      expect((await classify(wt, verified, head)).relation).toBe('task_changes');
    },
    GIT_TIMEOUT,
  );

  test(
    'G4b a hand-resolved conflict merge never settles',
    async () => {
      const { origin, verified, wt } = setup('t.txt', 'develop side\n');
      try {
        git(origin, 'merge', '-q', '--no-edit', 'develop');
      } catch {
        // expected: conflict on t.txt
      }
      writeFileSync(join(origin, 't.txt'), 'resolved + extra\n');
      git(origin, 'add', 't.txt');
      git(origin, 'commit', '-q', '--no-edit');
      const head = git(origin, 'rev-parse', 'HEAD');
      expect(['task_changes', 'unreadable']).toContain(
        (await classify(wt, verified, head)).relation,
      );
    },
    GIT_TIMEOUT,
  );

  test(
    'G5 rewritten history (verified not an ancestor) → task_changes',
    async () => {
      const { origin, wt } = setup();
      const other = git(origin, 'rev-parse', 'develop');
      const head = git(origin, 'rev-parse', 'HEAD');
      expect((await classify(wt, other, head)).relation).toBe('task_changes');
    },
    GIT_TIMEOUT,
  );

  test(
    'G6 missing objects / branch → unreadable',
    async () => {
      const { verified, wt } = setup();
      const r = await classifyHead(wt, {
        verifiedHead: verified,
        prHead: 'c'.repeat(40),
        branch: 'no-such-branch',
        baseBranch: 'develop',
      });
      expect(r.relation).toBe('unreadable');
    },
    GIT_TIMEOUT,
  );

  test(
    'G7 worktree: clean, behind the PR head, dirty, unpushed, off branch',
    async () => {
      const { origin, wt } = setup();
      git(wt, 'checkout', '-q', 'feat');
      const local = git(wt, 'rev-parse', 'HEAD');
      expect(await readWorktree(wt, 'feat', local)).toEqual({ ok: true });
      // GitHub's update-branch moved the PR head; the worktree is behind but has nothing unpublished.
      git(origin, 'merge', '-q', '--no-edit', 'develop');
      const head = git(origin, 'rev-parse', 'HEAD');
      git(wt, 'fetch', '-q', 'origin', 'feat');
      expect(await readWorktree(wt, 'feat', head)).toEqual({ ok: true });
      expect(await readWorktree(wt, 'other', head)).toEqual({
        ok: false,
        reason: 'worktree_unreadable',
      });
      commitAhead(wt);
      expect(await readWorktree(wt, 'feat', head)).toEqual({
        ok: false,
        reason: 'unpushed_changes',
      });
      dirty(wt);
      expect(await readWorktree(wt, 'feat', head)).toEqual({ ok: false, reason: 'worktree_dirty' });
      expect(await readWorktree(join(wt, 'missing'), 'feat', head)).toEqual({
        ok: false,
        reason: 'worktree_unreadable',
      });
    },
    GIT_TIMEOUT,
  );
});
