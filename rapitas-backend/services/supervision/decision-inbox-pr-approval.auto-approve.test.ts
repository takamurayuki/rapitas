/**
 * decision-inbox-pr-approval.auto-approve.test
 *
 * With plan auto-approve on, a protected-path PR no longer waits for a person
 * at merge (2026-12-05). The decision inbox must agree: otherwise it keeps the
 * task excluded from auto-run, and the merge guard refuses it as `excluded`
 * (task 1792 / PR #1971 sat like this after the merge rule changed).
 */
import { describe, expect, test } from 'bun:test';
import { protectedFilesAwaitingPerson } from './decision-inbox-pr-approval';

const FILE = '.github/workflows/tauri-build.yml';
const pr = { taskId: 1792, prNumber: 1971, repository: 'owner/repo' };
type Review = { author: string; state: string; commitSha: string | null };
const state = (reviews: Review[] = []) => ({
  state: 'OPEN',
  files: [FILE],
  headSha: 'h1',
  reviews,
});
const noApproval = async () => false;

describe('protectedFilesAwaitingPerson', () => {
  test('auto-approve on: nothing waits for a person', async () => {
    expect(await protectedFilesAwaitingPerson(state(), pr, noApproval, async () => true)).toEqual(
      [],
    );
  });

  test('auto-approve off: the protected files wait', async () => {
    expect(await protectedFilesAwaitingPerson(state(), pr, noApproval, async () => false)).toEqual([
      FILE,
    ]);
  });

  test('the setting cannot be read: the protected files wait', async () => {
    const broken = async () => {
      throw new Error('db');
    };
    expect(await protectedFilesAwaitingPerson(state(), pr, noApproval, broken)).toEqual([FILE]);
  });

  test('a person requested changes: waits even with auto-approve on', async () => {
    const reviews = [{ author: 'alice', state: 'CHANGES_REQUESTED', commitSha: 'h1' }];
    expect(
      await protectedFilesAwaitingPerson(state(reviews), pr, noApproval, async () => true),
    ).toEqual([FILE]);
  });
});
