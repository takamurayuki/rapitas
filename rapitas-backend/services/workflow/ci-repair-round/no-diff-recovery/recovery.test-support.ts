/**
 * recovery test support
 *
 * An in-memory PR / task / transition log behind RecoveryDeps, shared by the
 * no-diff recovery tests. Not a test file itself.
 */
import { deriveCiRepairRound } from '../round-state';
import type { RecordTransitionInput } from '../../transition-recorder';
import type { PrCheck } from '../../auto-merge-checks';
import type { RecoveryDeps } from './recovery';
import type { RecoveryRow } from './records';

export const HEAD = 'f'.repeat(40);
export const NEW_HEAD = 'a'.repeat(40);
export const link = (run: number, job: number) =>
  `https://github.com/o/r/actions/runs/${run}/job/${job}`;

/** Mutable state of the fake world. */
export interface World {
  rows: RecoveryRow[];
  task: { status: string; workflowStatus: string };
  prHead: string;
  localHead: string;
  branch: string;
  changes: string[];
  ahead: string;
  checks: PrCheck[] | null;
  behindBy: number | null;
  run: { headSha: string; status: string } | null;
  ghAccepts: boolean;
  holdAccepts: boolean;
  dropRecords: boolean;
  historyFails: boolean;
  cancelled: boolean[];
  reruns: string[];
  updates: number;
  clock: number;
}

/** Append a transition row to the fake log. */
export function addRow(w: World, cause: string, metadata: Record<string, unknown> = {}): void {
  w.rows.push({ cause, metadata: JSON.stringify(metadata), createdAt: new Date(++w.clock * 1000) });
}

/** A fresh no-diff round at HEAD with one failed Actions job and an up-to-date base. */
export function makeWorld(over: Partial<World> = {}): World {
  const w: World = {
    rows: [],
    task: { status: 'in-progress', workflowStatus: 'in_progress' },
    prHead: HEAD,
    localHead: HEAD,
    branch: 'bugfix/t',
    changes: [],
    ahead: '0',
    checks: [{ name: 'Test Backend', bucket: 'fail', link: link(900, 1) }],
    behindBy: 0,
    run: { headSha: HEAD, status: 'completed' },
    ghAccepts: true,
    holdAccepts: true,
    dropRecords: false,
    historyFails: false,
    cancelled: [false],
    reruns: [],
    updates: 0,
    clock: 0,
    ...over,
  };
  addRow(w, 'verify_awaiting_required_merge');
  addRow(w, 'ci_repair', { headSha: w.prHead, failedChecks: ['Test Backend'] });
  return w;
}

/**
 * Faked deps over `w`.
 *
 * @param w - World state / 偽の状態
 * @returns Deps for recoverCiNoDiff / 回復の依存
 */
export function worldDeps(w: World): RecoveryDeps {
  let cancelIdx = 0;
  return {
    readRound: async () => deriveCiRepairRound(w.rows),
    isCancelled: async () => w.cancelled[Math.min(cancelIdx++, w.cancelled.length - 1)] ?? false,
    readTask: async () => ({ ...w.task }),
    readHistory: async () => (w.historyFails ? null : [...w.rows]),
    resolveTarget: async () => ({
      prNumber: 7,
      branch: 'bugfix/t',
      cwd: '/wt',
      baseBranch: 'develop',
    }),
    listChanges: async () => w.changes,
    git: async (args) => {
      if (args[0] === 'rev-parse') return w.branch;
      if (args[0] === 'rev-list') return `${w.ahead}\n`;
      return '';
    },
    readPrHead: async () => w.prHead,
    readFailedChecks: async () => w.checks,
    readBehindBy: async () => w.behindBy,
    readRun: async () => w.run,
    rerunRun: async (_cwd, runId) => {
      if (w.ghAccepts) w.reruns.push(runId);
      return w.ghAccepts;
    },
    updateBranch: async () => {
      if (w.ghAccepts) w.updates++;
      return w.ghAccepts;
    },
    record: async (input: RecordTransitionInput) => {
      if (!w.dropRecords) addRow(w, input.cause, input.metadata);
    },
    hold: async (p) => {
      if (!w.holdAccepts) return false;
      w.task = { status: 'in-progress', workflowStatus: 'verify_done' };
      if (w.rows[w.rows.length - 1]?.cause !== 'verify_awaiting_required_merge') {
        addRow(w, 'verify_awaiting_required_merge', { source: p.source, ...p.metadata });
      }
      return true;
    },
  };
}
