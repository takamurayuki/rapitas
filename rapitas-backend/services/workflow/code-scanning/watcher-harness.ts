/**
 * watcher-harness
 *
 * Test-only: registers the mocks for the CodeQL watcher test (gh, DB and the
 * modules that reach git/GitHub) and exposes their state. Not responsible for
 * any assertion.
 *
 * NOTE: bun's mock.module is process-global — import from one test file only.
 */
import { mock } from 'bun:test';
import * as actualChildProcess from 'node:child_process';

export const TASK = 1611;
export const PR = 1778;
export const HEAD = 'a'.repeat(40);

interface Check {
  name: string;
  bucket: string;
}

export const alert = (
  number: number,
  path: string,
  tool = 'CodeQL',
  ruleId = 'js/file-system-race',
) => ({
  number,
  tool: { name: tool },
  rule: { id: ruleId, description: 'Potential file system race condition' },
  most_recent_instance: {
    location: { path, start_line: 124 },
    message: { text: 'The file may have changed since it was checked.' },
  },
});

const initialGh = () => ({
  checks: [] as Check[],
  /** Head SHA returned by successive `gh api .../pulls/N` reads; the last one repeats. */
  heads: [HEAD],
  prAlerts: [alert(7, 'rapitas-backend/services/worktree-changes.ts')] as
    | unknown[]
    | Error
    | string,
  baseAlerts: [] as unknown[] | Error,
  files: [{ filename: 'rapitas-backend/services/worktree-changes.ts' }] as unknown[] | Error,
  calls: [] as string[],
});

export const world = {
  gh: initialGh(),
  mode: 'merge' as 'merge' | 'pr',
  transitions: [] as Array<{ taskId: number; cause: string; metadata: string }>,
  verify: '',
  continueAnswers: [] as boolean[],
};

/** Answer one `gh api <endpoint>` call. */
function api(endpoint: string): string | Error {
  const { gh } = world;
  const page = (rows: unknown[]) => JSON.stringify(endpoint.endsWith('page=1') ? rows : []);
  if (endpoint.includes('/code-scanning/alerts')) {
    const answer = endpoint.includes('ref=refs/heads/') ? gh.baseAlerts : gh.prAlerts;
    if (answer instanceof Error) return answer;
    return typeof answer === 'string' ? answer : page(answer);
  }
  if (endpoint.includes(`/pulls/${PR}/files`)) {
    return gh.files instanceof Error ? gh.files : page(gh.files);
  }
  const sha = gh.heads.length > 1 ? (gh.heads.shift() as string) : gh.heads[0];
  return JSON.stringify({ head: { sha } });
}

/** Answer one shell `gh ...` command. */
function shell(command: string): string {
  if (command.includes(`pr checks ${PR}`)) return JSON.stringify(world.gh.checks);
  if (command.includes('mergeStateStatus')) return JSON.stringify({ mergeStateStatus: 'UNSTABLE' });
  if (command.includes('isDraft')) return JSON.stringify({ isDraft: false });
  if (command.includes('headRefOid')) return JSON.stringify({ headRefOid: HEAD });
  if (command.includes('run list')) return '[]';
  return '';
}

type Cb = (err: Error | null, result?: { stdout: string; stderr: string }) => void;
const execMock = mock((command: string, opts: unknown, cb?: Cb) => {
  const callback = (typeof opts === 'function' ? opts : cb) as Cb;
  world.gh.calls.push(command);
  callback(null, { stdout: shell(command), stderr: '' });
});
const execFileMock = mock((_file: string, args: string[], opts: unknown, cb?: Cb) => {
  const callback = (typeof opts === 'function' ? opts : cb) as Cb;
  world.gh.calls.push(args.join(' '));
  const answer = api(args[1]);
  if (answer instanceof Error) callback(answer);
  else callback(null, { stdout: answer, stderr: '' });
});
const childProcess = { ...actualChildProcess, exec: execMock, execFile: execFileMock };
mock.module('child_process', () => childProcess);
mock.module('node:child_process', () => childProcess);

const logger = { info() {}, warn() {}, error() {}, debug() {} };
mock.module('../../../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));

const byCause = (cause: string) => world.transitions.filter((t) => t.cause === cause);
const db = {
  workflowTransition: {
    count: async (a: { where: { cause: string } }) => byCause(a.where.cause).length,
    findFirst: async (a: { where: { cause: string } }) =>
      byCause(a.where.cause).slice(-1)[0] ?? null,
    findMany: async (a: { where: { cause: string } }) => byCause(a.where.cause),
    create: async (a: { data: { taskId: number; cause: string; metadata: string } }) => {
      world.transitions.push(a.data);
      return {};
    },
  },
  workflowFile: { findFirst: async () => ({ id: 1 }) },
  task: {
    findUnique: async () => ({ title: 'codeql', githubPrId: null, themeId: null }),
    update: async () => ({}),
  },
  gitHubPullRequest: { updateMany: async () => ({ count: 1 }) },
};
mock.module('../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));

mock.module('../workflow-file-utils', () => ({
  resolveWorkflowDir: async () => ({ dir: '/wf' }),
  readWorkflowFile: async () => world.verify,
  writeWorkflowFile: async (_taskId: number, _type: string, content: string) => {
    world.verify = content;
  },
  cleanupRootWorkflowFiles: async () => {},
  extractMarkdownFromOutput: () => null,
}));
export const enqueue = mock(async () => ({}));
mock.module('../workflow-queue', () => ({
  WorkflowQueueService: { getInstance: () => ({ enqueue }) },
}));
export const mergePullRequest = mock(async () => ({ success: true, mergeStrategy: 'squash' }));
mock.module('../../agents/orchestrator/git-operations/pr/branch-pr-ops', () => ({
  createBranch: async () => {},
  FOREIGN_PR_ERROR_PREFIX: 'foreign-pr:',
  createPullRequest: async () => ({ success: false }),
  mergePullRequest,
  revertChanges: async () => {},
}));
export const completeTaskRow = mock(async () => true);
mock.module('../auto-merge-completion', () => ({ completeTaskRow }));
mock.module('../auto-merge-candidates', () => ({
  findCandidates: async () => [
    {
      taskId: TASK,
      prNumber: PR,
      cwd: process.cwd(),
      mode: world.mode,
      baseBranch: 'develop',
      taskTitle: 'codeql',
      threshold: 5,
      integrationId: 1,
      repository: 'owner/repo',
    },
  ],
}));
mock.module('../auto-merge-task-guard', () => ({
  canContinueAutoMerge: async () => world.continueAnswers.shift() ?? true,
  checkPreMergeDecision: async () => ({ ok: true, headSha: HEAD }),
}));
mock.module('../auto-merge-premerge-gate', () => ({
  RATCHET_CHECK_NAME: 'file-size ratchet',
  runRatchetAtRef: async () => ({ ok: true }),
  evaluatePreMergeGate: async () => ({ ok: true }),
}));
mock.module('../auto-merge-baseline-drift', () => ({
  checkBaselineDrift: async () => {},
  resetBaselineDriftState: () => {},
}));
mock.module('../auto-merge-recovery', () => ({
  isConflictResolutionTaskFor: () => false,
  recoverMergedTasks: async () => [],
}));
mock.module('../stale-pr-reaper', () => ({ MAX_REAP_PER_TICK: 3, reapStalePrs: async () => ({}) }));
mock.module('../pr-state-reconciler', () => ({
  RECHECK_INTERVAL_MS: 1,
  MAX_CHECKS_PER_TICK: 1,
  reconcilePrStates: async () => ({}),
}));
mock.module('../../github/pr-link', () => ({
  resolveIntegrationId: async () => 1,
  ensureIntegrationId: async () => 1,
  linkAutoCreatedPr: async () => null,
}));
mock.module('../../github/conflict-task', () => ({
  fileConflictResolutionTask: async () => ({ created: false }),
}));
mock.module('../auto-merge-notify', () => ({ notify: async () => {} }));
mock.module('../verifier-completion-check', () => ({
  verifierConfirmedForCompletion: async () => true,
}));
mock.module('../auto-merge-pending-timeout', () => ({
  PENDING_TIMEOUT_MS: 1,
  handlePendingTimeout: async () => 'waiting',
}));
mock.module('../auto-merge-exhaustion', () => ({
  EXHAUSTED_CAUSE: 'auto_merge_exhausted',
  resetExhaustedRecheckCooldowns: () => {},
  markExhausted: async () => {},
  readExhaustionRecord: async () => null,
  decideTerminalState: async () => ({ skip: false }),
}));
mock.module('../self-verify-miss', () => ({ recordSelfVerifyMiss: async () => {} }));

/** Restore the default world: one CodeQL alert on a changed file. */
export function resetWorld(checks: Check[]): void {
  world.gh = { ...initialGh(), checks };
  world.mode = 'merge';
  world.transitions = [];
  world.verify = '';
  world.continueAnswers = [];
  mergePullRequest.mockClear();
  completeTaskRow.mockClear();
  enqueue.mockClear();
}
