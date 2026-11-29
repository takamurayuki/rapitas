/**
 * auto-merge-candidate-link
 *
 * The repository identity an auto-merge candidate carries from the PR row it
 * was selected from (task 1537), and the checkout lookup used to match a cwd
 * to that repository. Candidate discovery itself stays in auto-merge-candidates.
 */
import { makeOwnerRepoString, toOwnerRepoString, type OwnerRepoString } from '../github/owner-repo';

/** Reads which repository a checkout's `origin` points at (injectable for tests). */
export interface CandidateDeps {
  checkoutRepository: (dir: string) => Promise<OwnerRepoString | null>;
}

/** Production deps: the checkout's git remote. */
export const defaultCandidateDeps: CandidateDeps = {
  checkoutRepository: async (dir) => {
    // NOTE: imported lazily — many tests mock git-exec wholesale, and a static import here
    // would force every one of them to mirror ownerRepoFromGitRemote.
    const { ownerRepoFromGitRemote } = await import('../github/git-exec');
    const or = await ownerRepoFromGitRemote(dir).catch(() => null);
    return or ? toOwnerRepoString(or) : null;
  },
};

/** One task's PR, named by the row it was selected from. */
export interface PrLink {
  prNumber: number;
  baseBranch: string | null;
  integrationId: number;
  repository: OwnerRepoString;
}

type IntegrationNames = { ownerName: string; repositoryName: string } | null;

/**
 * Build a link from a PR row and its integration.
 *
 * @param prNumber - PR number / PR番号
 * @param row - The selected row with its integration / 選定した行
 * @returns The link, or null when the row has no integration / 連携が無ければ null
 */
export function linkOf(
  prNumber: number,
  row: { baseBranch: string | null; integrationId: number; integration?: IntegrationNames },
): PrLink | null {
  if (!row.integration) return null; // no repository to name — never guess one
  return {
    prNumber,
    baseBranch: row.baseBranch,
    integrationId: row.integrationId,
    repository: makeOwnerRepoString(row.integration.ownerName, row.integration.repositoryName),
  };
}
