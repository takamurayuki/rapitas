/**
 * backlog-promoter-no-change.test
 *
 * Task 2001: both promotion entrances skip (and close) a concern that nearly
 * duplicates one already closed as "no change needed". Real SQLite, real lists.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { installSqliteJuryHarness } from '../jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();

mock.module('../../observability', () => ({ logCycleEvent: () => {} }));
mock.module('../../decision-ledger', () => ({ recordFilingDecision: async () => {} }));
// The filing gate's network pre-check; no test here may reach it.
mock.module('../../memory/concern-relevance-check', () => ({
  checkConcernStillRelevant: async () => null,
}));
mock.module('../workflow-redispatch', () => ({
  REDISPATCH_DELAY_MS: 1000,
  scheduleWorkflowRedispatch: () => {},
}));

const { promoteBacklogForTheme } = await import('./backlog-promoter-execute');
const { attemptCriticalConcernBypass } = await import('./auto-run-idle-timer');
const { submitConcern } = await import('../../memory/concern-backlog-submit');

afterAll(dispose);

const DONE = '昇格処理が終了済みの懸念をもう一度タスクにしてしまう';
const DUP = '昇格処理が終了済みの懸念をもう一度タスクにしてしまう不具合';
const FRESH = '通知ベルの未読件数がダークモードで読めない';
const DETAIL = '昇格処理が同じ内容の懸念を繰り返しタスクにして一周分を無駄にする';

async function themeWithLimit(): Promise<number> {
  const theme = await db.theme.create({ data: { name: `t-${crypto.randomUUID()}` } });
  await db.userSettings.deleteMany();
  await db.userSettings.create({ data: { autoCreateFromBacklogLimit: 1 } });
  return theme.id;
}

async function seed(
  themeId: number,
  title: string,
  opts: { sourceId?: string; tags?: string[]; confidence?: number; severity?: string } = {},
): Promise<number> {
  const row = await db.knowledgeEntry.create({
    data: {
      sourceType: 'concern',
      sourceId: opts.sourceId ?? 'open',
      title,
      content: DETAIL,
      contentHash: crypto.randomUUID(),
      category: 'bug',
      tags: JSON.stringify([`severity:${opts.severity ?? 'medium'}`, ...(opts.tags ?? [])]),
      themeId,
      confidence: opts.confidence ?? 0.5,
      forgettingStage: 'active',
    },
  });
  return row.id;
}

const closed = (themeId: number, title = DONE) =>
  seed(themeId, title, { sourceId: 'resolved', tags: ['no-change-task:4242'] });
const rowOf = (id: number) => db.knowledgeEntry.findUniqueOrThrow({ where: { id } });
const filed = (themeId: number) => db.task.findMany({ where: { themeId } });

async function expectSkipped(dup: number, next: number, themeId: number) {
  const skipped = await rowOf(dup);
  expect(skipped.sourceId).toBe('resolved');
  expect(skipped.tags).toContain('"no-change-task:4242"');
  const tasks = await filed(themeId);
  expect(tasks).toHaveLength(1);
  expect((await rowOf(next)).sourceId).toBe(`task_${tasks[0].id}`);
}

describe('promotion against concerns closed as no change needed', () => {
  test('promoteBacklogForTheme skips a no-change duplicate', async () => {
    const themeId = await themeWithLimit();
    await closed(themeId);
    const dup = await seed(themeId, DUP, { confidence: 0.9 });
    const next = await seed(themeId, FRESH);
    expect(await promoteBacklogForTheme(themeId)).toBe(1);
    await expectSkipped(dup, next, themeId);
  });

  test('bypass promotes the next concern of the same severity', async () => {
    const themeId = await themeWithLimit();
    await closed(themeId);
    const dup = await seed(themeId, DUP, { severity: 'high', confidence: 0.9 });
    const next = await seed(themeId, FRESH, { severity: 'high' });
    expect(await attemptCriticalConcernBypass(themeId)).toBe(true);
    await expectSkipped(dup, next, themeId);
  });

  test('unrelated concern is promoted', async () => {
    for (const promote of [promoteBacklogForTheme, attemptCriticalConcernBypass]) {
      const themeId = await themeWithLimit();
      await closed(themeId);
      const fresh = await seed(themeId, FRESH, { severity: 'high' });
      await promote(themeId);
      expect((await rowOf(fresh)).sourceId).toStartWith('task_');
    }
  });

  // 2026-12-20: "Build Tauri App" needed no change, and the template text alone
  // closed the live "security" red one minute after it was filed.
  test('a CI red is promoted even when another workflow needed no change', async () => {
    for (const promote of [promoteBacklogForTheme, attemptCriticalConcernBypass]) {
      const themeId = await themeWithLimit();
      await closed(themeId, '[CI赤] rapitas/develop: Build Tauri App が失敗しています');
      const red = await seed(themeId, '[CI赤] rapitas/develop: security が失敗しています', {
        severity: 'high',
        tags: ['source:ci_watch'],
      });
      await promote(themeId);
      expect((await rowOf(red)).sourceId).toStartWith('task_');
    }
  });

  test('short title is never a duplicate', async () => {
    const themeId = await themeWithLimit();
    await closed(themeId, '通知不具合');
    const short = await seed(themeId, '通知不具合');
    expect(await promoteBacklogForTheme(themeId)).toBe(1);
    expect((await rowOf(short)).sourceId).toStartWith('task_');
  });

  test('threshold is inclusive', async () => {
    const { isNearDuplicate, bigramJaccard } = await import('../../memory/theme-saturation');
    const exact = bigramJaccard(DONE, DUP);
    expect(isNearDuplicate({ title: DUP }, { title: DONE }, exact)).toBe(true);
    expect(isNearDuplicate({ title: DUP }, { title: DONE }, exact + 1e-9)).toBe(false);
  });

  test('promotion waits for a pending closure', async () => {
    const themeId = await themeWithLimit();
    const { beginNoChangeClosure } = await import('../../memory/concern-no-change');
    const dup = await seed(themeId, DUP, { confidence: 0.9 });
    const release = beginNoChangeClosure();
    const running = promoteBacklogForTheme(themeId);
    await Bun.sleep(200);
    expect(await filed(themeId)).toHaveLength(0);
    await closed(themeId);
    release();
    expect(await running).toBe(0);
    expect((await rowOf(dup)).sourceId).toBe('resolved');
  });

  test('reopened concern is promoted', async () => {
    const themeId = await themeWithLimit();
    await closed(themeId);
    const reopened = await seed(themeId, DUP, { tags: ['no-change-task:4242'] });
    expect(await promoteBacklogForTheme(themeId)).toBe(1);
    expect((await rowOf(reopened)).sourceId).toStartWith('task_');
  });

  test('other theme reference is ignored', async () => {
    const elsewhere = await themeWithLimit();
    await closed(elsewhere);
    const themeId = await themeWithLimit();
    const dup = await seed(themeId, DUP);
    expect(await promoteBacklogForTheme(themeId)).toBe(1);
    expect((await rowOf(dup)).sourceId).toStartWith('task_');
  });
});

describe('filing gate shares the near-duplicate judgement', () => {
  test('submitConcern rejects a near-duplicate of an open concern', async () => {
    const themeId = await themeWithLimit();
    // The gate scans open concerns across themes, so rows of earlier tests must go.
    await db.knowledgeEntry.deleteMany();
    const existing = await seed(themeId, DONE);
    const dup = await submitConcern({ title: DUP, detail: DETAIL, themeId });
    expect(dup).toMatchObject({ id: existing, reason: 'near-duplicate', stored: false });
    const fresh = await submitConcern({ title: FRESH, detail: DETAIL, themeId });
    expect(fresh.stored).toBe(true);
  });
});

describe('pools larger than one read page', () => {
  const fill = (themeId: number, sourceId: string, tags: string[]) =>
    db.knowledgeEntry.createMany({
      data: Array.from({ length: 600 }, (_, i) => ({
        sourceType: 'concern',
        sourceId,
        title: `filler-${i}`,
        content: DETAIL,
        contentHash: crypto.randomUUID(),
        tags: JSON.stringify(tags),
        themeId,
        confidence: 0.1,
        forgettingStage: 'active',
      })),
    });

  test('both entrances skip a duplicate behind 600 other open concerns', async () => {
    for (const promote of [promoteBacklogForTheme, attemptCriticalConcernBypass]) {
      const themeId = await themeWithLimit();
      await closed(themeId);
      await fill(themeId, 'open', ['severity:low']);
      const dup = await seed(themeId, DUP, { severity: 'high', confidence: 0.9 });
      const next = await seed(themeId, FRESH, { severity: 'high' });
      await promote(themeId);
      await expectSkipped(dup, next, themeId);
    }
  });

  test('a closed concern behind 600 other closed ones still blocks its duplicate', async () => {
    const themeId = await themeWithLimit();
    await fill(themeId, 'resolved', ['no-change-task:1']);
    await closed(themeId);
    const dup = await seed(themeId, DUP, { confidence: 0.9 });
    const next = await seed(themeId, FRESH);
    expect(await promoteBacklogForTheme(themeId)).toBe(1);
    await expectSkipped(dup, next, themeId);
  });
});

describe('promotion against a citation of a closed concern', () => {
  const CITE = `cite:${'a'.repeat(64)}:420:rapitas-backend/services/memory/concern-no-change.ts`;
  const UNRELATED = '設定画面の保存ボタンを連打すると二重に送信される';

  test('both promotion entrances skip a citation duplicate', async () => {
    for (const promote of [promoteBacklogForTheme, attemptCriticalConcernBypass]) {
      const themeId = await themeWithLimit();
      await seed(themeId, DONE, { sourceId: 'resolved', tags: ['no-change-task:4242', CITE] });
      const dup = await seed(themeId, FRESH, { severity: 'high', confidence: 0.9, tags: [CITE] });
      const next = await seed(themeId, UNRELATED, { severity: 'high' });
      await promote(themeId);
      await expectSkipped(dup, next, themeId);
    }
  });
});
