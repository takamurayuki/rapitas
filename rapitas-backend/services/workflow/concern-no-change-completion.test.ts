/**
 * concern-no-change-completion.test
 *
 * Task 2001: a promoted task that ends with "no change needed" closes its
 * origin concern (and near-duplicates) through both completion entrances, and
 * the realized-reward readers still find the origin. Real SQLite.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { installSqliteJuryHarness } from './jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();

// The completion's outcome evaluation is out of scope here; keep the real one off.
mock.module('./completion-outcome', () => ({ recordCompletionOutcome: async () => {} }));
mock.module('./verifier-completion-check', () => ({
  verifierConfirmedForCompletion: async () => true,
}));
mock.module('../notes/deliverables/deliverable-completion', () => ({
  onTaskCompleted: () => {},
  recordTaskCompletionTx: async () => {},
}));

const { completeReviewedTask } = await import('./requirement-replan-commit');
const { replanSnapshotDigest } = await import('./requirement-replan-evidence');
const { readReviewedPlanPolicy } = await import('./reviewed-plan-policy');
const { settlePublication } = await import('./publish/publication-settle');
const { getBacklogArmStats } = await import('./auto-run/backlog-bandit');
const { recordIdeationCalibration } = await import('./outcome-ideation-calibration');

type Client = Parameters<typeof completeReviewedTask>[0];
const client = db as unknown as Client;

afterAll(dispose);

const TITLE = '昇格処理が終了済みの懸念をもう一度タスクにしてしまう';
const DUP = '昇格処理が終了済みの懸念をもう一度タスクにしてしまう不具合';
const OTHER = '通知ベルの未読件数がダークモードで読めない';
const DETAIL = '昇格処理が同じ内容の懸念を繰り返しタスクにして一周分を無駄にする';

async function seedTheme(): Promise<number> {
  return (await db.theme.create({ data: { name: `t-${crypto.randomUUID()}` } })).id;
}

async function seedTask(themeId: number | null, over: Record<string, unknown> = {}) {
  const task = await db.task.create({
    data: {
      title: 't',
      status: 'in-progress',
      workflowStatus: 'verify_done',
      autoCreatedFromBacklog: true,
      themeId,
      ...over,
    },
  });
  for (const fileType of ['plan', 'verify']) {
    await db.workflowFile.create({
      data: { taskId: task.id, fileType, content: `# ${fileType}`, sha256: 's', sizeBytes: 1 },
    });
  }
  return task.id;
}

async function seedConcern(
  themeId: number | null,
  title: string,
  sourceId = 'open',
  tags: string[] = [],
  confidence = 0.5,
): Promise<number> {
  const row = await db.knowledgeEntry.create({
    data: {
      sourceType: 'concern',
      sourceId,
      title,
      content: DETAIL,
      contentHash: crypto.randomUUID(),
      category: 'bug',
      tags: JSON.stringify(['severity:medium', ...tags]),
      themeId,
      confidence,
      forgettingStage: 'active',
    },
  });
  return row.id;
}

const concern = async (id: number) => {
  const row = await db.knowledgeEntry.findUniqueOrThrow({ where: { id } });
  return { sourceId: row.sourceId, tags: JSON.parse(row.tags) as string[] };
};

/** A receipt whose digest matches the task as it is in the database now. */
async function receiptFor(taskId: number) {
  const task = await db.task.findUniqueOrThrow({ where: { id: taskId } });
  const planPolicy = await readReviewedPlanPolicy(
    db as never,
    task.workflowMode ?? 'comprehensive',
  );
  const snapshotDigest = replanSnapshotDigest({
    title: task.title,
    description: task.description ?? '',
    goals: [],
    constraints: [],
    acceptanceCriteria: [],
    planPolicy,
    plan: '# plan',
    verify: '# verify',
  });
  return {
    taskId,
    executionId: null,
    evaluatedUpdatedAt: task.updatedAt,
    review: {
      snapshotDigest,
      durationMs: 1,
      tokensUsed: 1,
      modelName: null,
      verdict: { kind: 'no_mismatch' as const, reason: 'ok' },
    },
  };
}

const viaReview = async (
  taskId: number,
  cause: 'verify_passed' | 'verify_no_change_confirmed' = 'verify_no_change_confirmed',
) => completeReviewedTask(client, await receiptFor(taskId), { cause });

const viaSettle = (taskId: number, noChange = true, blocked = false) =>
  settlePublication({
    taskId,
    verifyContent: '# verify',
    source: 'test',
    metadata: {},
    acpr: (blocked
      ? { error: 'push failed', requested: { autoCommit: true, autoCreatePR: true } }
      : noChange
        ? {
            requested: { autoCommit: true, autoCreatePR: true },
            autoCommitResult: { success: true, filesChanged: 0 },
            autoPRResult: { success: false, error: 'No commits between develop and branch' },
          }
        : { requested: { autoCommit: false, autoCreatePR: false } }) as never,
    publisher: {
      isNoChangeCompletion: () => noChange,
      handleVerifyGateBlocked: async () => ({}),
    },
  });

/** Origin of a finished task, one duplicate and one unrelated open concern. */
async function scene() {
  const themeId = await seedTheme();
  const taskId = await seedTask(themeId);
  const origin = await seedConcern(themeId, TITLE, `task_${taskId}`);
  const dup = await seedConcern(themeId, DUP);
  const other = await seedConcern(themeId, OTHER);
  return { themeId, taskId, origin, dup, other };
}

async function expectClosed(s: Awaited<ReturnType<typeof scene>>) {
  const origin = await concern(s.origin);
  expect(origin.sourceId).toBe('resolved');
  expect(origin.tags).toContain(`no-change-task:${s.taskId}`);
  expect(origin.tags).toContain(`no-change-origin:${s.taskId}`);
  const dup = await concern(s.dup);
  expect(dup.sourceId).toBe('resolved');
  expect(dup.tags).toContain(`no-change-task:${s.taskId}`);
  expect(dup.tags).not.toContain(`no-change-origin:${s.taskId}`);
  expect((await concern(s.other)).sourceId).toBe('open');
}

async function expectUntouched(s: Awaited<ReturnType<typeof scene>>) {
  expect((await concern(s.origin)).sourceId).toBe(`task_${s.taskId}`);
  expect((await concern(s.dup)).sourceId).toBe('open');
  expect((await concern(s.other)).sourceId).toBe('open');
}

describe('no-change completion closes concerns', () => {
  test('completeReviewedTask closes the origin and its duplicate', async () => {
    const s = await scene();
    expect((await viaReview(s.taskId)).committed).toBe(true);
    await expectClosed(s);
  });

  test('settlePublication closes the origin and its duplicate', async () => {
    const s = await scene();
    expect(await viaSettle(s.taskId)).toBe('completed');
    await expectClosed(s);
  });

  test('non-concern task changes nothing', async () => {
    const s = await scene();
    const plain = await seedTask(s.themeId);
    expect((await viaReview(plain)).committed).toBe(true);
    await expectUntouched(s);
  });

  test('themeless origin closes alone', async () => {
    const taskId = await seedTask(null);
    const origin = await seedConcern(null, TITLE, `task_${taskId}`);
    const dup = await seedConcern(null, DUP);
    expect((await viaReview(taskId)).committed).toBe(true);
    expect((await concern(origin)).sourceId).toBe('resolved');
    expect((await concern(dup)).sourceId).toBe('open');
  });

  test('other theme stays open', async () => {
    const s = await scene();
    const elsewhere = await seedConcern(await seedTheme(), DUP);
    await viaReview(s.taskId);
    expect((await concern(elsewhere)).sourceId).toBe('open');
  });

  test('a CI red stays open when a similar concern needed no change', async () => {
    const s = await scene();
    const red = await seedConcern(s.themeId, DUP, 'open', ['source:ci_watch']);
    await viaReview(s.taskId);
    await expectClosed(s);
    expect((await concern(red)).sourceId).toBe('open');
  });

  test('reopened sibling stays open', async () => {
    const s = await scene();
    const reopened = await seedConcern(s.themeId, DUP, 'open', ['no-change-task:999999']);
    await viaReview(s.taskId);
    expect((await concern(reopened)).sourceId).toBe('open');
  });

  test('second completion does not retag', async () => {
    const s = await scene();
    await viaReview(s.taskId);
    await viaReview(s.taskId);
    await viaSettle(s.taskId);
    const tags = (await concern(s.origin)).tags;
    expect(tags.filter((t) => t === `no-change-task:${s.taskId}`)).toHaveLength(1);
    expect(tags.filter((t) => t === `no-change-origin:${s.taskId}`)).toHaveLength(1);
  });

  test('closure failure keeps the completion', async () => {
    const s = await scene();
    await db.$executeRawUnsafe(
      "CREATE TRIGGER reject_close BEFORE UPDATE ON KnowledgeEntry BEGIN SELECT RAISE(ABORT, 'ledger down'); END",
    );
    try {
      expect((await viaReview(s.taskId)).committed).toBe(true);
      await expectUntouched(s);
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER reject_close');
    }
  });

  test('does not overwrite a promoted sibling', async () => {
    const s = await scene();
    const { closeConcernsForNoChangeTask } = await import('../memory/concern-no-change');
    // Another promotion takes the duplicate between the read and the write.
    const racing = new Proxy(db.knowledgeEntry, {
      get(target, prop) {
        if (prop !== 'updateMany') return Reflect.get(target, prop);
        return async (args: { where: { id: number } }) => {
          if (args.where.id === s.dup) {
            await target.update({ where: { id: s.dup }, data: { sourceId: 'task_777' } });
          }
          return target.updateMany(args as never);
        };
      },
    });
    await closeConcernsForNoChangeTask({ knowledgeEntry: racing } as never, s.taskId);
    expect((await concern(s.origin)).sourceId).toBe('resolved');
    expect((await concern(s.dup)).sourceId).toBe('task_777');
  });

  test('verify_passed leaves concerns unchanged', async () => {
    const reviewed = await scene();
    expect((await viaReview(reviewed.taskId, 'verify_passed')).committed).toBe(true);
    await expectUntouched(reviewed);
    const settled = await scene();
    expect(await viaSettle(settled.taskId, false)).toBe('completed');
    await expectUntouched(settled);
  });

  test('blocked publication leaves concerns unchanged', async () => {
    const s = await scene();
    expect(await viaSettle(s.taskId, false, true)).toBe('publication_failed');
    await expectUntouched(s);
  });

  test('cancelled task leaves concerns unchanged', async () => {
    const s = await scene();
    await db.task.update({
      where: { id: s.taskId },
      data: { status: 'cancelled', workflowStatus: 'draft' },
    });
    expect((await viaReview(s.taskId)).committed).toBe(false);
    expect(await viaSettle(s.taskId)).toBe('already_moved');
    await expectUntouched(s);
  });
});

describe('readers of a closed origin', () => {
  test('closed origin still counts in arm stats', async () => {
    const s = await scene();
    await viaReview(s.taskId);
    const stats = await getBacklogArmStats(db as never, s.themeId);
    expect(stats.concern.pulls).toBe(1);
  });

  test('calibration picks the origin, not the duplicate', async () => {
    const themeId = await seedTheme();
    const taskId = await seedTask(themeId);
    await seedConcern(themeId, DUP, 'open', [], 0.9);
    const origin = await seedConcern(themeId, TITLE, `task_${taskId}`, [], 0.3);
    await viaReview(taskId);
    await recordIdeationCalibration(taskId, 'completed', true, 0);
    const event = await db.timelineEvent.findFirstOrThrow({
      where: { eventType: 'ideation_calibration', correlationId: `task_${taskId}` },
    });
    expect(JSON.parse(event.payload).entryId).toBe(origin);
  });
});

describe('pool larger than one read page', () => {
  test('a duplicate behind 600 other open concerns is closed by both completions', async () => {
    for (const complete of [viaReview, viaSettle]) {
      const themeId = await seedTheme();
      const taskId = await seedTask(themeId);
      await seedConcern(themeId, TITLE, `task_${taskId}`);
      await db.knowledgeEntry.createMany({
        data: Array.from({ length: 600 }, (_, i) => ({
          sourceType: 'concern',
          sourceId: 'open',
          title: `filler-${i}`,
          content: DETAIL,
          contentHash: crypto.randomUUID(),
          tags: '[]',
          themeId,
          forgettingStage: 'active',
        })),
      });
      const dup = await seedConcern(themeId, DUP);
      await complete(taskId);
      expect((await concern(dup)).sourceId).toBe('resolved');
    }
  });
});

const CITED_PATH = 'rapitas-backend/services/memory/concern-no-change.ts';
const CITE = `cite:${'a'.repeat(64)}:420:${CITED_PATH}`;
const OTHER_CITE = `cite:${'a'.repeat(64)}:420:${CITED_PATH.toUpperCase()}`;
const LOC = `loc:${CITED_PATH}:34-43`;

/** One reference and candidates of a fresh theme, judged by one of the two functions. */
async function judge(
  target: 'close' | 'retire',
  referenceTags: string[],
  candidates: { title: string; tags: string[] }[],
) {
  const { closeConcernsForNoChangeTask, retireNoChangeDuplicates } =
    await import('../memory/concern-no-change');
  const themeId = await seedTheme();
  const taskId = await seedTask(themeId);
  const reason = `no-change-task:${target === 'close' ? taskId : 4242}`;
  if (target === 'close') {
    await seedConcern(themeId, TITLE, `task_${taskId}`, referenceTags);
  } else {
    await seedConcern(themeId, TITLE, 'resolved', [...referenceTags, reason]);
  }
  const ids: number[] = [];
  for (const c of candidates) ids.push(await seedConcern(themeId, c.title, 'open', c.tags));
  if (target === 'close') await closeConcernsForNoChangeTask(db as never, taskId);
  else await retireNoChangeDuplicates(db as never, themeId);
  return { reason, rows: await Promise.all(ids.map(concern)) };
}

describe.each(['close', 'retire'] as const)('citation match (%s)', (target) => {
  test('場面1: cite が一致すれば題名が違っても閉じる', async () => {
    const tags = [CITE, LOC];
    const { reason, rows } = await judge(target, tags, [{ title: OTHER, tags }]);
    expect(rows[0].sourceId).toBe('resolved');
    expect(rows[0].tags).toContain(reason);
  });

  test('場面2: cite が違っても題名が近ければ閉じる', async () => {
    const { rows } = await judge(target, [CITE], [{ title: DUP, tags: [OTHER_CITE] }]);
    expect(rows[0].sourceId).toBe('resolved');
  });

  // The near-title control proves the judgement ran: both functions swallow errors.
  test('場面3: cite も題名も違えば閉じない', async () => {
    const { rows } = await judge(
      target,
      [CITE, LOC],
      [
        { title: OTHER, tags: [OTHER_CITE, LOC] },
        { title: DUP, tags: [] },
      ],
    );
    expect(rows.map((r) => r.sourceId)).toEqual(['open', 'resolved']);
  });

  test('場面4: cite が片方か両方に無ければ閉じない', async () => {
    for (const [reference, candidate] of [
      [[CITE, LOC], [LOC]],
      [[LOC], [CITE, LOC]],
      [[LOC], [LOC]],
    ]) {
      const { rows } = await judge(target, reference, [
        { title: OTHER, tags: candidate },
        { title: DUP, tags: [] },
      ]);
      expect(rows.map((r) => r.sourceId)).toEqual(['open', 'resolved']);
    }
  });

  test('場面5: 開き直した行と CI 赤は cite が一致しても閉じない', async () => {
    const { rows } = await judge(
      target,
      [CITE],
      [
        { title: OTHER, tags: [CITE, 'no-change-task:999999'] },
        { title: OTHER, tags: [CITE, 'source:ci_watch'] },
        { title: DUP, tags: [] },
      ],
    );
    expect(rows.map((r) => r.sourceId)).toEqual(['open', 'open', 'resolved']);
  });
});

describe('citation match through the completion entrances', () => {
  test('both completions close a citation match', async () => {
    for (const complete of [viaReview, viaSettle]) {
      const themeId = await seedTheme();
      const taskId = await seedTask(themeId);
      await seedConcern(themeId, TITLE, `task_${taskId}`, [CITE, LOC]);
      const cited = await seedConcern(themeId, OTHER, 'open', [CITE, LOC]);
      await complete(taskId);
      expect((await concern(cited)).sourceId).toBe('resolved');
    }
  });
});
