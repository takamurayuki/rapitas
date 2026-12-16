/**
 * pr-snapshot
 *
 * One `gh pr view` that returns everything that can change an auto-merge verdict
 * (state, head, base, draft, merge state, CI rollup) as a fingerprint.
 * NOT responsible for deciding anything from it — see candidate-memo.ts.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ghPath } from '../auto-merge-checks';

const execFileAsync = promisify(execFile);

/** Fields that together decide merge / hold / fail for a PR. */
const SNAPSHOT_FIELDS =
  'number,url,state,headRefOid,baseRefName,baseRefOid,isDraft,mergeStateStatus,statusCheckRollup';

/** What one snapshot tells the watcher. */
export interface PrSnapshot {
  /** Lower-cased GitHub state: open | closed | merged. */
  state: string;
  /** Base branch GitHub reports, when present. */
  baseRef?: string;
  /** Raw `mergeStateStatus` (e.g. DIRTY); undefined when GitHub did not return it. */
  mergeState?: string;
  /** Stable text; equal fingerprints mean nothing GitHub-side changed. */
  fingerprint: string;
}

interface RollupEntry {
  name?: string;
  context?: string;
  status?: string;
  state?: string;
  conclusion?: string;
}

/**
 * Build the fingerprint from a parsed `gh pr view` payload; CI rollup entries are
 * sorted so a reordered list does not look like a change.
 *
 * @param raw - Parsed gh JSON. / gh の JSON
 * @returns The snapshot, or null when the payload has no state. / 状態が無ければ null
 */
export function snapshotFromJson(
  raw: Record<string, unknown>,
  expect?: { prNumber: number; repository: string },
): PrSnapshot | null {
  if (typeof raw.state !== 'string') return null;
  if (expect) {
    // Fail closed: an answer for another PR or repo must never settle or hold this one.
    if (raw.number !== expect.prNumber) return null;
    const url = typeof raw.url === 'string' ? raw.url.toLowerCase() : '';
    if (!url.includes(`github.com/${expect.repository.toLowerCase()}/pull/`)) return null;
  }
  const rollup = Array.isArray(raw.statusCheckRollup)
    ? (raw.statusCheckRollup as RollupEntry[])
        .map(
          (e) => `${e.name ?? e.context ?? ''}=${e.status ?? e.state ?? ''}/${e.conclusion ?? ''}`,
        )
        .sort()
    : [];
  const fingerprint = JSON.stringify([
    raw.headRefOid,
    raw.baseRefName,
    raw.baseRefOid,
    raw.isDraft,
    raw.mergeStateStatus,
    rollup,
  ]);
  const state = raw.state.toLowerCase();
  // Fail closed: an unknown lifecycle word must never become a fingerprint or settle a PR.
  if (!['open', 'closed', 'merged'].includes(state)) return null;
  return {
    state,
    fingerprint,
    baseRef: typeof raw.baseRefName === 'string' ? raw.baseRefName : undefined,
    mergeState: typeof raw.mergeStateStatus === 'string' ? raw.mergeStateStatus : undefined,
  };
}

/**
 * Read one PR's snapshot with a single gh call and no shell.
 *
 * @param cwd - Repo working directory. / リポジトリ作業ディレクトリ
 * @param prNumber - PR number. / PR番号
 * @param repository - owner/repo the candidate belongs to; passed as --repo so the cwd remote cannot decide. / 対象リポジトリ
 * @returns The snapshot, or null on any gh/parse/identity failure. / 失敗時は null
 */
export async function readPrSnapshot(
  cwd: string,
  prNumber: number,
  repository: string,
): Promise<PrSnapshot | null> {
  try {
    // NOTE: ghPath() is quoted for shell use on Windows; execFile needs the bare path.
    const { stdout } = await execFileAsync(
      ghPath().replace(/^"|"$/g, ''),
      ['pr', 'view', String(prNumber), '--repo', repository, '--json', SNAPSHOT_FIELDS],
      { cwd, encoding: 'utf8', timeout: 30_000, windowsHide: true },
    );
    return snapshotFromJson(JSON.parse(stdout) as Record<string, unknown>, {
      prNumber,
      repository,
    });
  } catch {
    return null;
  }
}
