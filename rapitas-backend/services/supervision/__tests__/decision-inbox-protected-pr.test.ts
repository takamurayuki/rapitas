import { describe, expect, test } from 'bun:test';
import { collectProtectedPathPrs, matchProtectedPaths } from '../decision-inbox-protected-pr';
import { isHumanApprovedAtHead, protectedFilesAwaitingDecision } from '../decision-inbox-pr-state';
import type { InboxStore, PrCandidate, PrDecisionState } from '../decision-inbox-types';
import { fakeInboxStore, openPr, prCandidate } from './decision-inbox-fakes';

describe('matchProtectedPaths', () => {
  test('matches every protected path from CLAUDE.md', () => {
    const hit = [
      'rapitas-backend/services/agents/verification/automated-verifier.ts',
      'rapitas-backend/services/workflow/completion-gate.ts',
      'rapitas-backend/services/workflow/phase-output-validator-x.ts',
      'rapitas-backend/services/workflow/verify-self-repair.ts',
      'rapitas-backend/services/workflow/phase-critic.ts',
      'rapitas-backend/services/workflow/phase-critic-prompts.ts',
      '.github/workflows/ci.yml',
      '.husky/pre-commit',
      'scripts/pre-commit-check.cjs',
      'scripts/auto-fix-commit.cjs',
      'scripts/primary-guard-hook.cjs',
    ];
    expect(matchProtectedPaths(hit)).toEqual(hit);
  });

  test('normalises Windows separators', () => {
    expect(matchProtectedPaths(['.husky\\pre-commit'])).toEqual(['.husky\\pre-commit']);
  });

  test('ignores look-alikes', () => {
    expect(
      matchProtectedPaths([
        'rapitas-backend/services/workflow/completion.ts',
        'rapitas-backend/services/agents/other/x.ts',
        'docs/.github/workflows-notes.md',
        'scripts/pre-commit.cjs',
        'README.md',
      ]),
    ).toEqual([]);
  });
});

describe('PR decision rule', () => {
  const approved = (over: Partial<PrDecisionState['reviews'][number]> = {}) => ({
    author: 'alice',
    state: 'APPROVED',
    commitSha: 'head1',
    ...over,
  });

  test('a human approval of the current head settles it', () => {
    const s = openPr(['.husky/x'], { reviews: [approved()] });
    expect(isHumanApprovedAtHead(s)).toBe(true);
    expect(protectedFilesAwaitingDecision(s)).toEqual([]);
  });

  test('an approval of an older head, a bot approval, or a withdrawn approval does not', () => {
    for (const reviews of [
      [approved({ commitSha: 'old' })],
      [approved({ author: 'dependabot[bot]' })],
      [approved(), { author: 'alice', state: 'DISMISSED', commitSha: 'head1' }],
      [approved(), { author: 'alice', state: 'CHANGES_REQUESTED', commitSha: 'head1' }],
    ]) {
      expect(protectedFilesAwaitingDecision(openPr(['.husky/x'], { reviews }))).toEqual([
        '.husky/x',
      ]);
    }
  });

  test('a comment after an approval keeps the approval', () => {
    const s = openPr(['.husky/x'], {
      reviews: [approved(), { author: 'alice', state: 'COMMENTED', commitSha: 'head1' }],
    });
    expect(protectedFilesAwaitingDecision(s)).toEqual([]);
  });

  test('merged or closed PRs need no decision', () => {
    expect(protectedFilesAwaitingDecision(openPr(['.husky/x'], { state: 'MERGED' }))).toEqual([]);
    expect(protectedFilesAwaitingDecision(openPr(['.husky/x'], { state: 'CLOSED' }))).toEqual([]);
  });
});

describe('collectProtectedPathPrs', () => {
  const prs: PrCandidate[] = [
    prCandidate({ taskId: 11, prNumber: 1 }),
    prCandidate({ taskId: 12, prNumber: 2 }),
    prCandidate({ taskId: 13, prNumber: 3 }),
  ];

  test('includes only PRs touching a protected path, listing the files', async () => {
    const store = fakeInboxStore({ findOpenPrCandidates: async () => prs });
    const files: Record<number, string[]> = {
      1: ['.husky/pre-commit', 'a.ts'],
      2: ['a.ts', 'b.ts'],
      3: [],
    };
    const { items, unknownTaskIds } = await collectProtectedPathPrs(store, async (pr) =>
      openPr(files[pr.prNumber]!),
    );
    expect(items.map((i) => i.taskId)).toEqual([11]);
    expect(items[0]).toMatchObject({ kind: 'protectedPathPr', recommended: '' });
    expect(items[0]!.summary).toContain('.husky/pre-commit');
    expect(items[0]!.summary).not.toContain('a.ts');
    expect(unknownTaskIds.size).toBe(0);
  });

  test('a PR registered by hand and one found through githubPrId are judged the same way', async () => {
    // Both arrive as candidates from the store; the collector does not care how the link was made.
    const store = fakeInboxStore({
      findOpenPrCandidates: async () => [
        prCandidate({ taskId: 21, prNumber: 7, integrationId: 2 }), // manual link (linkedTaskId)
        prCandidate({ taskId: 22, prNumber: 8, integrationId: 2 }), // githubPrId fallback
      ],
    });
    const { items } = await collectProtectedPathPrs(store, async () =>
      openPr(['.github/workflows/ci.yml']),
    );
    expect(items.map((i) => i.taskId)).toEqual([21, 22]);
  });

  test('the same PR seen through both link paths counts once; another PR of the task stays', async () => {
    const store = fakeInboxStore({
      findOpenPrCandidates: async () => [
        prCandidate({ taskId: 31, prNumber: 5 }),
        prCandidate({ taskId: 31, prNumber: 5 }),
        prCandidate({ taskId: 31, prNumber: 6 }),
        prCandidate({ taskId: 31, prNumber: 5, integrationId: 9, repository: 'x/y' }),
      ],
    });
    const { items } = await collectProtectedPathPrs(store, async () => openPr(['.husky/x']));
    expect(items).toHaveLength(3);
  });

  test('an approved PR is not listed', async () => {
    const store = fakeInboxStore({ findOpenPrCandidates: async () => [prs[0]!] });
    const { items } = await collectProtectedPathPrs(store, async () =>
      openPr(['.husky/x'], { reviews: [{ author: 'bob', state: 'APPROVED', commitSha: 'head1' }] }),
    );
    expect(items).toEqual([]);
  });

  test('a failing lookup is recorded as unknown, not as "no protected files"', async () => {
    const store = fakeInboxStore({ findOpenPrCandidates: async () => prs });
    const { items, unknownTaskIds } = await collectProtectedPathPrs(store, async (pr) => {
      if (pr.prNumber === 1) throw new Error('gh down');
      return openPr(pr.prNumber === 2 ? ['.github/workflows/ci.yml'] : []);
    });
    expect(items.map((i) => i.taskId)).toEqual([12]);
    expect([...unknownTaskIds]).toEqual([11]);
  });
});

// Task 1742: a person can approve the head in the app, since GitHub refuses a self-approval.
describe('collectProtectedPathPrs with in-app approvals', () => {
  const one = [prCandidate({ taskId: 11, prNumber: 1 })];
  const collect = (
    hasAppApproval: InboxStore['hasAppApproval'],
    over: Partial<PrDecisionState> = {},
  ) =>
    collectProtectedPathPrs(
      fakeInboxStore({ findOpenPrCandidates: async () => one, hasAppApproval }),
      async () => openPr(['.husky/x', 'a.ts'], over),
    );
  const approvedHead = (sha: string) => async (key: { headSha: string }) => key.headSha === sha;

  test('an approved head drops out, and a moved head returns', async () => {
    expect((await collect(approvedHead('head1'))).items).toEqual([]);
    expect((await collect(approvedHead('head1'), { headSha: 'head2' })).items).toHaveLength(1);
  });

  test('the item carries what the approval is bound to', async () => {
    const { items } = await collect(async () => false);
    expect(items[0]!.pr).toEqual({
      number: 1,
      repository: 'o/r',
      headSha: 'head1',
      protectedFiles: ['.husky/x'],
      changesRequested: false,
    });
  });

  test('an unreadable approval record keeps the item, not "unknown"', async () => {
    const { items, unknownTaskIds } = await collect(async () => {
      throw new Error('db down');
    });
    expect(items).toHaveLength(1);
    expect(unknownTaskIds.size).toBe(0);
  });

  test('a standing CHANGES_REQUESTED keeps the item and says so', async () => {
    const { items } = await collect(async () => true, {
      reviews: [{ author: 'bob', state: 'CHANGES_REQUESTED', commitSha: 'old' }],
    });
    expect(items[0]!.pr!.changesRequested).toBe(true);
  });

  test('an unknown head or repository offers nothing to approve', async () => {
    expect((await collect(async () => true, { headSha: null })).items[0]!.pr).toBeUndefined();
    const { items } = await collectProtectedPathPrs(
      fakeInboxStore({
        findOpenPrCandidates: async () => [
          prCandidate({ taskId: 11, prNumber: 1, repository: null }),
        ],
        hasAppApproval: async () => true,
      }),
      async () => openPr(['.husky/x']),
    );
    expect(items[0]!.pr).toBeUndefined();
  });
});
