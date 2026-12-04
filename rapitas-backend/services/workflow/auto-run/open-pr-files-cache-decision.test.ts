/**
 * open-pr-files-cache-decision.test
 *
 * Task 1537 verify F6: the uncached PR read used by the decision inbox and the
 * pre-merge guard, against payloads shaped like `gh pr view --json
 * state,files,headRefOid,reviews`. It must name the repository it asks, and
 * fail (never answer "no files" / "approved") when it cannot tell.
 */
import { describe, expect, test } from 'bun:test';
import { fetchPrDecisionState } from './open-pr-files-cache-decision';

const GH_PAYLOAD = JSON.stringify({
  state: 'OPEN',
  files: [{ path: '.husky/pre-commit' }, { path: ' src/a.ts ' }, { path: '' }],
  headRefOid: 'abc123',
  reviews: [
    { author: { login: 'alice' }, state: 'APPROVED', commit: { oid: 'abc123' } },
    { author: { login: 'renovate[bot]' }, state: 'commented' },
  ],
});

const recording = (stdout: string | Error) => {
  const calls: Array<{ command: string; cwd: string }> = [];
  return {
    calls,
    deps: {
      execGh: async (command: string, cwd: string) => {
        calls.push({ command, cwd });
        if (stdout instanceof Error) throw stdout;
        return stdout;
      },
    },
  };
};

describe('fetchPrDecisionState', () => {
  test('parses state, files, head and reviews from a gh payload', async () => {
    const r = recording(GH_PAYLOAD);
    const s = await fetchPrDecisionState(
      { prNumber: 7, repository: 'owner/repo', cwd: '/wt' },
      r.deps,
    );
    expect(s).toEqual({
      state: 'OPEN',
      files: ['.husky/pre-commit', 'src/a.ts'],
      headSha: 'abc123',
      reviews: [
        { author: 'alice', state: 'APPROVED', commitSha: 'abc123' },
        { author: 'renovate[bot]', state: 'COMMENTED', commitSha: null },
      ],
    });
    expect(r.calls[0]!.command).toContain('pr view 7 --repo owner/repo --json');
    expect(r.calls[0]!.cwd).toBe('/wt');
  });

  test('without a valid repository it asks the checkout, never another repo', async () => {
    const r = recording(GH_PAYLOAD);
    await fetchPrDecisionState({ prNumber: 7, repository: 'not a repo; rm', cwd: '/wt' }, r.deps);
    expect(r.calls[0]!.command).not.toContain('--repo');
  });

  test('neither a repository nor a checkout: throws before running gh', async () => {
    const r = recording(GH_PAYLOAD);
    await expect(
      fetchPrDecisionState({ prNumber: 7, repository: null, cwd: null }, r.deps),
    ).rejects.toThrow('no repository');
    expect(r.calls).toHaveLength(0);
  });

  test.each([
    ['gh fails', new Error('HTTP 502')],
    ['the payload is not JSON', 'gh: rate limited'],
    ['the payload has no state', JSON.stringify({ files: [] })],
  ])('%s: throws, so the caller keeps the PR as unknown', async (_label, out) => {
    const r = recording(out);
    await expect(
      fetchPrDecisionState({ prNumber: 7, repository: 'owner/repo', cwd: null }, r.deps),
    ).rejects.toThrow();
  });

  test('a merged PR with no head reported keeps headSha null (not approved)', async () => {
    const r = recording(JSON.stringify({ state: 'merged', files: [], reviews: [] }));
    const s = await fetchPrDecisionState(
      { prNumber: 7, repository: 'owner/repo', cwd: null },
      r.deps,
    );
    expect(s).toMatchObject({ state: 'MERGED', headSha: null, files: [] });
  });
});
