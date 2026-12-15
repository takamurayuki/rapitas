/**
 * Task 1664: an operator-only answer on a verified, unchanged PR returns to
 * `verify_done` and is handed to the watcher; anything unproven keeps the old
 * route. Real SQLite and real git; only gh and the redispatch are replaced.
 */
import { afterAll, beforeEach, describe, expect, mock, setDefaultTimeout, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../src/generated/sqlite-init-sql';
import {
  cleanupRepos,
  commitAhead,
  dirty,
  makeRepo,
  switchBranch,
  type TempRepo,
} from '../../../../services/workflow/ci-repair-round/head-unchanged.fixture';

// Real git and SQLite per case exceed the 5s default under load, and a timed-out case
// then breaks the next ones with foreign-key errors.
setDefaultTimeout(20_000);

const dir = mkdtempSync(join(tmpdir(), 'rapitas-operator-only-'));
const dbPath = join(dir, 'test.db');
const initializer = new Database(dbPath);
initializer.exec(SQLITE_INIT_SQL);
initializer.close();
const baseDb = new PrismaClient({
  datasources: { db: { url: `file:${dbPath.replaceAll('\\', '/')}` } },
});
// One-shot fault injection at a query boundary; every other query is real.
let failQueueWrite = false;
let failRecordRead = false;
const db = baseDb.$extends({
  query: {
    workflowQueueItem: {
      async updateMany({ args, query }) {
        if (failQueueWrite) {
          failQueueWrite = false;
          throw new Error('injected hold failure');
        }
        return query(args);
      },
    },
    workflowTransition: {
      async findMany({ args, query }) {
        if (failRecordRead) throw new Error('injected read failure');
        return query(args);
      },
    },
  },
});
const createLogger = () => ({ info() {}, warn() {}, error() {}, debug() {} });
mock.module('../../../../config', () => ({ prisma: db, createLogger }));
mock.module('../../../../config/database', () => ({ prisma: db }));
mock.module('../../../../config/logger', () => ({ createLogger }));
const redispatch = mock(async (_taskId: number) => {});
mock.module('../workflow-handlers-resume-redispatch', () => ({
  triggerRedispatchAfterResume: redispatch,
  triggerReExecutionAfterAnswer: mock(async () => {}),
}));
let readPrHead: () => Promise<string | null> = async () => null;
const realChecks = await import('../../../../services/workflow/auto-merge-checks');
mock.module('../../../../services/workflow/auto-merge-checks', () => ({
  ...realChecks,
  readHeadSha: () => readPrHead(),
}));

const files = await import('../../../../services/workflow/workflow-file-utils');
const { judgeOperatorOnlyAnswer } = await import('./operator-only-verified-route');
const { applyResumeFromQuestionAnswerLocked } =
  await import('../workflow-handlers-resume-continuation');
const { readTaskAwaitingCi } = await import('../../../../services/workflow/awaiting-ci-lookup');
const { canContinueAutoMerge } =
  await import('../../../../services/workflow/auto-merge-task-guard');

const BRANCH = 'feature/t1664';
const OTHER_SHA = 'b'.repeat(40);
const T0 = Date.now() - 3_600_000;
const at = (seconds: number) => new Date(T0 + seconds * 1000);
const eligible = { requiresOperatorAction: true, planImpact: 'none' };

interface Row {
  cause: string;
  s: number;
  metadata?: Record<string, unknown>;
}
interface Scenario {
  previousStatus: string;
  taskStatus: string;
  haltReason: string | null;
  githubPrId: number | null;
  worktree: string;
  rows: Row[];
  commit: { s: number; hash: string } | null;
  pauseCause: string;
  pauseAt: number;
  questions: Array<{ id: string; option: Record<string, unknown> }>;
  selections: Array<{ questionId: string; selectedKey: string | null }>;
}

let repo: TempRepo;

function scenario(): Scenario {
  return {
    previousStatus: 'plan_approved',
    taskStatus: 'in-progress',
    haltReason: null,
    githubPrId: 42,
    worktree: repo.dir,
    rows: [
      { cause: 'file_saved:verify', s: 0 },
      { cause: 'verify_passed_awaiting_ci', s: 20, metadata: { publishedHead: repo.sha } },
      { cause: 'verify_awaiting_required_merge', s: 30 },
    ],
    commit: { s: 10, hash: repo.sha },
    pauseCause: 'file_saved:question',
    pauseAt: 100,
    questions: [{ id: 'Q1', option: eligible }],
    selections: [{ questionId: 'Q1', selectedKey: 'A' }],
  };
}

async function seed(s: Scenario): Promise<number> {
  const task = await db.task.create({
    data: {
      title: 'operator only fixture',
      status: s.taskStatus,
      workflowStatus: 'awaiting_question',
      haltReason: s.haltReason,
      githubPrId: s.githubPrId,
    },
  });
  const config = await db.developerModeConfig.create({ data: { taskId: task.id } });
  await db.agentSession.create({
    data: { configId: config.id, worktreePath: s.worktree, branchName: BRANCH },
  });
  const questions = s.questions.map((q) => ({
    id: q.id,
    summary: 'rerun CI',
    options: [{ key: 'A', label: 'operator reruns CI', ...q.option }],
  }));
  await files.writeWorkflowFile(
    task.id,
    'question',
    `# q\n\n\`\`\`json:options\n${JSON.stringify({ questions })}\n\`\`\``,
  );
  for (const row of s.rows) {
    await db.workflowTransition.create({
      data: {
        taskId: task.id,
        toStatus: 'verify_done',
        actor: 'system',
        cause: row.cause,
        metadata: JSON.stringify(row.metadata ?? {}),
        createdAt: at(row.s),
      },
    });
  }
  if (s.commit) {
    await db.activityLog.create({
      data: {
        taskId: task.id,
        action: 'auto_commit_created',
        metadata: JSON.stringify({ hash: s.commit.hash }),
        createdAt: at(s.commit.s),
      },
    });
  }
  await db.workflowTransition.create({
    data: {
      taskId: task.id,
      fromStatus: s.previousStatus,
      toStatus: 'awaiting_question',
      actor: 'system',
      cause: s.pauseCause,
      metadata: JSON.stringify({ previousStatus: s.previousStatus }),
      createdAt: at(s.pauseAt),
    },
  });
  return task.id;
}

const resume = (taskId: number, s: Scenario) =>
  applyResumeFromQuestionAnswerLocked({
    taskId,
    actor: 'user',
    answer: 'A. rerun done',
    selections: s.selections,
  });

async function setPolicy(enabled: boolean): Promise<void> {
  await db.userSettings.deleteMany();
  await db.userSettings.create({
    data: {
      autoCommitDefault: enabled,
      autoCreatePRDefault: enabled,
      autoMergePRDefault: enabled,
    },
  });
}

beforeEach(async () => {
  failQueueWrite = false;
  failRecordRead = false;
  redispatch.mockClear();
  repo = makeRepo(BRANCH);
  readPrHead = async () => repo.sha;
  await db.workflowTransition.deleteMany();
  await db.activityLog.deleteMany();
  await db.task.deleteMany();
  await setPolicy(true);
});
afterAll(async () => {
  await db.$disconnect();
  cleanupRepos();
  rmSync(dir, { recursive: true, force: true });
});

const accepted: Array<[string, (s: Scenario) => void]> = [
  ['without ci_repair, matched by publishedHead', () => {}],
  [
    'after a ci_repair round that left the head unchanged',
    (s) => s.rows.push({ cause: 'ci_repair', s: 40, metadata: { headSha: repo.sha } }),
  ],
  ['without publishedHead, matched by auto_commit_created', (s) => (s.rows[1].metadata = {})],
  ['with a null publishedHead', (s) => (s.rows[1].metadata = { publishedHead: null })],
  ['asked from verify_done', (s) => (s.previousStatus = 'verify_done')],
  [
    'asked from in_progress on a todo task',
    (s) => {
      s.previousStatus = 'in_progress';
      s.taskStatus = 'todo';
    },
  ],
  ['with the hold recorded before the verify save', (s) => (s.rows[2].s = -5)],
  ['with state-only rows after the pass', (s) => s.rows.push({ cause: 'task_requeued', s: 50 })],
];

describe('operator-only answer on a verified, unchanged PR', () => {
  test.each(accepted)('returns to verify_done %s', async (_name, mutate) => {
    const s = scenario();
    mutate(s);
    const taskId = await seed(s);

    const result = await resume(taskId, s);

    expect(result.toStatus).toBe('verify_done');
    const task = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(task).toMatchObject({ workflowStatus: 'verify_done', status: 'in-progress' });
    expect(redispatch).not.toHaveBeenCalled();
    expect(await readTaskAwaitingCi(taskId)).toBe(true);
    expect(await canContinueAutoMerge(taskId)).toBe(true);
    const resolved = await db.workflowTransition.findFirstOrThrow({
      where: { taskId, cause: 'question_resolved' },
    });
    expect(resolved.toStatus).toBe('verify_done');
    expect(JSON.parse(resolved.metadata ?? '{}')).toMatchObject({
      operatorAnswer: { answer: 'A. rerun done' },
      operatorOnlyVerified: { head: repo.sha, prNumber: 42 },
    });
  });
});

const addRow =
  (cause: string, seconds = 50) =>
  (s: Scenario) => {
    s.rows.push({ cause, s: seconds });
  };

const refused: Array<[string, (s: Scenario) => void | Promise<void>]> = [
  ['no verification pass', (s) => void s.rows.splice(1)],
  ['a pass only from before the latest verify save', addRow('file_saved:verify', 60)],
  ['a pass recorded after the question', (s) => void (s.pauseAt = 15)],
  ['a pass recorded at the same instant as the question', (s) => void (s.pauseAt = 20)],
  ['a verify_repair', addRow('verify_repair')],
  ['a verify_repair between the save and the pass', addRow('verify_repair', 5)],
  ['a replanned plan', addRow('file_saved:plan')],
  ['a redone research', addRow('file_saved:research')],
  ['a plan revision request', addRow('plan_revision_requested')],
  ['a requirement replan', addRow('requirement_evidence_replan')],
  ['adopted criteria', addRow('criteria_review_adopted')],
  ['an invalid-plan replan', addRow('plan_invalid_replan')],
  ['a pushed ci repair fix', addRow('ci_repair_fix_pushed')],
  ['a failed ci repair publish', addRow('ci_repair_publish_failed')],
  ['an unresolved late failure', addRow('late_fail_verify_admitted')],
  ['a changed PR head', () => void (readPrHead = async () => OTHER_SHA)],
  ['a local commit ahead of the PR', () => void commitAhead(repo.dir)],
  ['uncommitted changes', () => dirty(repo.dir)],
  ['another branch checked out', () => switchBranch(repo.dir, 'other')],
  [
    'an unknown baseline',
    (s) => {
      s.rows[1].metadata = {};
      s.commit = null;
    },
  ],
  [
    'an auto commit from an earlier round only',
    (s) => {
      s.rows[1].metadata = {};
      s.commit = { s: -10, hash: repo.sha };
    },
  ],
  [
    'a published head that differs, without falling back',
    (s) => {
      s.rows[1].metadata = { publishedHead: OTHER_SHA };
    },
  ],
  ['a malformed published head', (s) => void (s.rows[1].metadata = { publishedHead: 'abc' })],
  ['an unreadable PR head', () => void (readPrHead = async () => null)],
  [
    'a gh read that throws',
    () => {
      readPrHead = async () => {
        throw new Error('gh down');
      };
    },
  ],
  ['no linked PR', (s) => void (s.githubPrId = null)],
  ['an unreadable worktree', (s) => void (s.worktree = join(dir, 'missing'))],
  ['records that cannot be read', () => void (failRecordRead = true)],
  ['planImpact omitted', (s) => void (s.questions[0].option = { requiresOperatorAction: true })],
  ['no requiresOperatorAction', (s) => void (s.questions[0].option = { planImpact: 'none' })],
  [
    'a mix with an ineligible option',
    (s) => {
      s.questions.push({ id: 'Q2', option: { planImpact: 'none' } });
      s.selections.push({ questionId: 'Q2', selectedKey: 'A' });
    },
  ],
  ['an unanswered question', (s) => void s.questions.push({ id: 'Q2', option: eligible })],
  ['an unmatched selection', (s) => void s.selections.push({ questionId: 'Q1', selectedKey: 'Z' })],
  [
    'a selection without a key',
    (s) => void s.selections.push({ questionId: 'Q9', selectedKey: null }),
  ],
  ['no selections', (s) => void (s.selections = [])],
  ['a halted task', (s) => void (s.haltReason = 'cost_limit')],
  ['a blocked task', (s) => void (s.taskStatus = 'blocked')],
  ['a policy the watcher does not follow', () => setPolicy(false)],
  ['a question asked before implementation', (s) => void (s.previousStatus = 'research_done')],
  ['a dedicated question', (s) => void (s.pauseCause = 'criteria_review_question')],
  // #1913: the screen-mock question has its own answer; never resumed to verify_done.
  ['the screen mock question', (s) => void (s.pauseCause = 'screen_mock_question')],
  [
    'a verify_repair arriving during the gh read',
    () => {
      readPrHead = async () => {
        const task = await db.task.findFirstOrThrow();
        await db.workflowTransition.create({
          data: {
            taskId: task.id,
            toStatus: 'plan_approved',
            actor: 'system',
            cause: 'verify_repair',
          },
        });
        return repo.sha;
      };
    },
  ],
];

describe('anything unproven keeps the old route', () => {
  test.each(refused)('resumes to the pre-question status with %s', async (_name, mutate) => {
    const s = scenario();
    await mutate(s);
    const taskId = await seed(s);

    const result = await resume(taskId, s);

    expect(result.toStatus).toBe(s.previousStatus as typeof result.toStatus);
    expect(redispatch).toHaveBeenCalledTimes(1);
  });
});

describe('the hand-over itself', () => {
  test('redispatches when the merge hold cannot be written', async () => {
    const s = scenario();
    const taskId = await seed(s);
    await db.workflowQueueItem.create({
      data: { taskId, status: 'running', currentPhase: 'implement' },
    });
    failQueueWrite = true;

    const result = await resume(taskId, s);

    expect(result.toStatus).toBe('verify_done');
    expect(redispatch).toHaveBeenCalledTimes(1);
    expect(await readTaskAwaitingCi(taskId)).toBe(false);
  });

  test('a second answer to the same question is refused and holds only once', async () => {
    const s = scenario();
    const taskId = await seed(s);
    await resume(taskId, s);

    await expect(resume(taskId, s)).rejects.toThrow('awaiting_question');

    expect(
      await db.workflowTransition.count({
        where: { taskId, cause: 'verify_awaiting_required_merge' },
      }),
    ).toBe(2);
    expect(redispatch).not.toHaveBeenCalled();
  });
});

describe('judgeOperatorOnlyAnswer — screen mock question (#1913)', () => {
  const judge = async (pauseCause: string) => {
    const s = scenario();
    s.pauseCause = pauseCause;
    const taskId = await seed(s);
    return judgeOperatorOnlyAnswer({
      taskId,
      previousStatus: 'plan_approved',
      selections: s.selections,
      pause: { cause: pauseCause, createdAt: at(s.pauseAt) },
    });
  };

  test('proves the same pause when it is an ordinary question', async () => {
    expect(await judge('file_saved:question')).not.toBeNull();
  });

  test('keeps the old route for screen_mock_question', async () => {
    expect(await judge('screen_mock_question')).toBeNull();
  });
});
