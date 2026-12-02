/**
 * process-cwd/cwd-residue
 *
 * Chooses the processes a finished phase left behind whose only link to the
 * task worktree is their working directory. Not responsible for stopping them
 * (phase-residue-sweep does, through the verified kill) or for the protection
 * rules (decideKillTargets is reused).
 *
 * NOTE: Task 1612, operator decisions. D1: a process qualifies only when the
 * topmost ancestor still inside the worktree has lost its direct parent, so a
 * user's terminal, a dev server or a check the backend started stays. Known
 * limit: a child behind a live intermediate whose cwd is outside is not found.
 * D2: investigation snapshots (_base-*) are shared between tasks and have no
 * single owner, so cwd matching is not applied to them.
 */
import { createLogger } from '../../../../config/logger';
import { decideKillTargets } from '../../../../../scripts/process-kill/verified-kill.cjs';
import type { ProcessRow } from '../verified-kill';
import type { CwdReadResult } from './read-process-cwd';

const logger = createLogger('cwd-residue');

/** Inputs of {@link findCwdResidue}. */
export interface CwdResidueInput {
  workdir: string;
  /** The whole process table. */
  rows: ProcessRow[];
  portOwners: Iterable<number>;
  /** Live agents with descendants and identity-rejected PIDs. */
  sparePids: Iterable<number>;
  /** Phase end in the table's birth unit; later births are the next phase. */
  cutoff: bigint;
  /** Reader of working directories; omitted = no cwd matching. */
  readCwds?: (pids: number[]) => Promise<CwdReadResult>;
}

const normalize = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
const hasBirth = (row: ProcessRow) => /^\d+$/.test(row.birth);

function isOrphanedChain(
  start: ProcessRow,
  byPid: Map<number, ProcessRow>,
  inside: Set<number>,
): boolean {
  const seen = new Set([start.pid]);
  let current = start;
  for (;;) {
    if (current.ppid <= 0) return false;
    const parent = byPid.get(current.ppid);
    if (!parent) return true;
    // An unknown birth cannot prove the PID was reused: treat the parent as alive.
    if (!hasBirth(parent)) return false;
    if (BigInt(parent.birth) > BigInt(current.birth)) return true;
    if (!inside.has(parent.pid) || seen.has(parent.pid)) return false;
    seen.add(parent.pid);
    current = parent;
  }
}

/**
 * Find orphaned processes whose cwd is the worktree or below it. A failed read
 * is logged and yields nothing, so the other candidates are still handled.
 *
 * @param input - Table, protections, phase end and reader / 表と保護と読取
 * @returns Candidate rows (identity still checked by the caller) / 候補の行
 */
export async function findCwdResidue(input: CwdResidueInput): Promise<ProcessRow[]> {
  const { workdir, rows, portOwners, sparePids, cutoff, readCwds } = input;
  const root = normalize(workdir);
  if (!readCwds || root.slice(root.lastIndexOf('\\') + 1).startsWith('_base-')) return [];
  // Protected processes are never read, so they count as "alive and outside"
  // and nothing below them can qualify.
  const readable = decideKillTargets(
    {
      targets: rows.map((r) => ({ pid: r.pid, birth: r.birth, exe: r.exe, cmd: r.cmd })),
      strictBirth: true,
      sparePids: [...sparePids],
    },
    rows,
    undefined,
    portOwners,
  ).kill.filter((r) => hasBirth(r) && BigInt(r.birth) <= cutoff);
  if (readable.length === 0) return [];
  let read: CwdReadResult;
  try {
    read = await readCwds(readable.map((r) => r.pid));
  } catch (err) {
    logger.warn({ err, workdir }, '[cwd-residue] cwd read failed; cwd matching skipped');
    return [];
  }
  if (read.unreadable > 0) {
    logger.debug({ unreadable: read.unreadable }, '[cwd-residue] some cwds were unreadable');
  }
  const matches = readable.filter((row) => {
    const entry = read.cwds.get(row.pid);
    // The same birth proves the cwd belongs to the process listed in the table.
    if (!entry || entry.birth !== row.birth) return false;
    const cwd = normalize(entry.cwd);
    return cwd === root || cwd.startsWith(`${root}\\`);
  });
  const inside = new Set(matches.map((r) => r.pid));
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  return matches.filter((row) => isOrphanedChain(row, byPid, inside));
}
