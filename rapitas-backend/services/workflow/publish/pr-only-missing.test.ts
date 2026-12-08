/**
 * pr-only-missing tests: true only when the verified commit is on both the local
 * and the remote branch and the task has no open PR; anything unreadable is false.
 */
import { beforeEach, expect, mock, test } from 'bun:test';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
let local: string | null = A;
let remote: string | null = A;
mock.module('../../agents/orchestrator/git-operations/pr/create/remote-branch-head', () => ({
  readLocalBranchHead: async () => local,
  readRemoteBranchHead: async () => remote,
  isBranchAlreadyPublished: async () => local !== null && local === remote,
}));
let openPr: () => Promise<{ id: number } | null> = async () => null;
mock.module('../../../config/database', () => ({
  prisma: { gitHubPullRequest: { findFirst: () => openPr() } },
}));

const { isPrOnlyMissing } = await import('./pr-only-missing');
const input = { taskId: 1654, gitCwd: '/wt', branchName: 'feature/x', verifiedRevision: A };

beforeEach(() => {
  local = A;
  remote = A;
  openPr = async () => null;
});

test('published verified commit with no open PR is pr-only-missing', async () => {
  expect(await isPrOnlyMissing(input)).toBe(true);
});

test('an open PR means the PR is not what is missing', async () => {
  openPr = async () => ({ id: 1 });

  expect(await isPrOnlyMissing(input)).toBe(false);
});

test('a local or remote head that is not the verified commit is false', async () => {
  for (const [l, r] of [
    [B, A],
    [A, B],
    [B, B],
  ]) {
    local = l;
    remote = r;
    expect(await isPrOnlyMissing(input)).toBe(false);
  }
});

test('unreadable state is not pr-only-missing', async () => {
  remote = null;
  expect(await isPrOnlyMissing(input)).toBe(false);

  remote = A;
  openPr = async () => {
    throw new Error('db down');
  };
  expect(await isPrOnlyMissing(input)).toBe(false);
});

test('a missing branch name or verified revision is false', async () => {
  expect(await isPrOnlyMissing({ ...input, branchName: null })).toBe(false);
  expect(await isPrOnlyMissing({ ...input, branchName: undefined })).toBe(false);
  local = null;
  remote = null;
  expect(await isPrOnlyMissing({ ...input, verifiedRevision: null })).toBe(false);
});
