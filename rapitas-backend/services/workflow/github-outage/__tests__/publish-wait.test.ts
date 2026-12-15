/**
 * github-outage — the case table of a failed publication (task 1732, acceptance 1)
 *
 * Runs the REAL PR stage with a fake push / gh and a fake status page: during an outage a failed
 * push or PR creation waits; without one, or with an unreadable status page, it fails as before;
 * after recovery a success closes the wait.
 */
import { describe, test, expect, beforeEach, spyOn } from 'bun:test';
import {
  installPublishHarness,
  useFakeStatusPage,
  resetWorld,
  linkOpenPr,
  causes,
  seedTransition,
  performAutoCommitAndPR,
  prisma,
  world,
  OUTAGE,
  HEALTHY,
  TASK_ID,
} from './publish-harness';

installPublishHarness();

const records = await import('../publish-wait-records');
const { publicationStateAfter } = await import('../publish-wait');
const { githubOutageLines } = await import('../../../assistant/status/status-sections');

const request = { outageWait: { source: 'verify_http' } };
const publish = () => performAutoCommitAndPR(TASK_ID, '# verify', request);
const stateOf = async (r: Awaited<ReturnType<typeof publish>>) =>
  publicationStateAfter(prisma, TASK_ID, r);
const open = () => records.isPublishWaitOpen(prisma, TASK_ID);
const parked = () => records.isPublishWaitParked(prisma, TASK_ID);

beforeEach(async () => {
  resetWorld();
  await useFakeStatusPage();
});

describe('失敗した公開処理のケース表', () => {
  const rows = [
    { name: '障害中の push の失敗は待つ', pr: true, status: OUTAGE, state: 'waiting' },
    { name: '障害中の PR 作成の失敗は待つ', pr: false, status: OUTAGE, state: 'waiting' },
    { name: '障害でないときの push の失敗は今までどおり', pr: true, status: HEALTHY },
    { name: '状態の API が読めないときの失敗は今までどおり', pr: true, status: null },
    { name: '状態の API が読めないときの PR 作成の失敗', pr: false, status: null },
  ];
  for (const row of rows) {
    test(row.name, async () => {
      if (row.pr) linkOpenPr();
      world.pushOk = false;
      world.createOk = false;
      world.status = row.status;
      const result = await publish();
      expect(result.autoPRResult?.success).toBe(false);
      expect(await stateOf(result)).toBe((row.state ?? 'normal') as 'waiting' | 'normal');
      expect(await open()).toBe(row.state === 'waiting');
    });
  }

  test('復旧後にやり直して成功すると、待ちが閉じて進む', async () => {
    linkOpenPr();
    world.pushOk = false;
    world.status = OUTAGE;
    await publish();
    expect(await open()).toBe(true);
    expect(await parked()).toBe(true);

    world.pushOk = true;
    await useFakeStatusPage();
    world.status = HEALTHY;
    expect(await stateOf(await publish())).toBe('normal');
    expect(await open()).toBe(false);
    expect(causes()).toContain('publish_outage_closed');
  });
});

describe('待ちの記録', () => {
  beforeEach(() => {
    linkOpenPr();
    world.pushOk = false;
    world.status = OUTAGE;
  });

  test('再開できない呼び出し元（指定なし）は待ちを作らない', async () => {
    await performAutoCommitAndPR(TASK_ID, '# verify');
    expect(await open()).toBe(false);
  });

  test('停止されたタスクには待ちを作らない', async () => {
    world.executionStatus = 'cancelled';
    await publish();
    expect(await open()).toBe(false);
  });

  test('開いた待ちがあるうちの、障害でない失敗は未公開のまま（成功扱いにしない）', async () => {
    await publish();
    await useFakeStatusPage();
    world.status = HEALTHY;
    expect(await stateOf(await publish())).toBe('unpublished');
    expect(await open()).toBe(true);
  });

  test('人の操作など新しい遷移があると、待ちの形ではなくなるがマージは止めたまま', async () => {
    await publish();
    seedTransition('manual_status_change');
    expect(await parked()).toBe(false);
    expect(await open()).toBe(true);
  });

  test('blocked になったタスクは選び直せる形になる', async () => {
    await publish();
    world.task.status = 'blocked';
    expect(await parked()).toBe(false);
    expect(await open()).toBe(true);
  });

  test('状態ファイルが消えても、DB の記録で待ちを続ける', async () => {
    await publish();
    await useFakeStatusPage();
    expect(await parked()).toBe(true);
  });

  test('PR 作成のロックに負けた側は、勝った側の待ちを読む', async () => {
    await publish();
    world.task.prCreationLockedAt = new Date();
    setTimeout(() => (world.task.prCreationLockedAt = null), 50);
    const lost = await publish();
    expect(await stateOf(lost)).toBe('waiting');
  });
});

describe('読み取り・書き込みの失敗と境界', () => {
  beforeEach(() => {
    linkOpenPr();
    world.pushOk = false;
    world.status = OUTAGE;
  });

  test('障害の判定が例外になったら、待ちを残す', async () => {
    const gate = await import('../gate');
    gate._setGithubOutageDepsForTests({
      fetchStatus: () => {
        throw new Error('status boom');
      },
    });
    expect(await stateOf(await publish())).toBe('waiting');
    expect(await open()).toBe(true);
  });

  test('待ちを書けなければ、公開済みとは扱わない', async () => {
    const create = spyOn(prisma.workflowTransition, 'create').mockRejectedValue(new Error('db'));
    const result = await publish();
    create.mockRestore();
    expect(result.outageWait).toBe('record_failed');
    expect(await stateOf(result)).toBe('unpublished');
  });

  test('記録が読めなければ、未公開かつ起動しない側に倒す', async () => {
    const result = await publish();
    delete result.outageWait;
    const find = spyOn(prisma.workflowTransition, 'findFirst').mockRejectedValue(new Error('db'));
    expect(await stateOf(result)).toBe('unpublished');
    expect(await parked()).toBe(true);
    find.mockRestore();
  });

  test('遷移の記録が1件も無いタスクは待ちではない', async () => {
    expect(await open()).toBe(false);
    expect(await parked()).toBe(false);
  });
});

describe('状況の表示', () => {
  test('公開待ちを番号つきで出し、公開が成功したら消す', async () => {
    linkOpenPr();
    world.pushOk = false;
    world.status = OUTAGE;
    await publish();
    const waiting = () => githubOutageLines().filter((line) => line.includes('公開待ち'));
    expect(waiting()).toHaveLength(1);
    expect(waiting()[0]).toContain(`#${TASK_ID}`);
    world.pushOk = true;
    await publish();
    expect(waiting()).toEqual([]);
  });
});

describe('疑いと無差分', () => {
  beforeEach(() => {
    linkOpenPr();
    world.pushOk = false;
  });

  for (const [name, repo, expected] of [
    ['このリポジトリが疑い中なら待つ', 'https://github.com/o/r', 'waiting'],
    ['別のリポジトリだけが疑い中なら、今までどおり', 'https://github.com/o/other', 'normal'],
  ] as const) {
    test(name, async () => {
      const state = await import('../state');
      state.getOutageState().episode = { kind: 'suspected', suspectedRepos: [repo] } as never;
      expect(await stateOf(await publish())).toBe(expected);
      expect(await open()).toBe(expected === 'waiting');
    });
  }

  test('公開するものが無い失敗は、障害中でも待ちを作らない', async () => {
    world.status = OUTAGE;
    world.noDiff = true;
    await publish();
    expect(await open()).toBe(false);
    expect(causes()).not.toContain('publish_outage_wait');
  });

  test('開いた待ちは、公開するものが無いと分かった回で閉じる', async () => {
    world.status = OUTAGE;
    await publish();
    world.noDiff = true;
    await publish();
    expect(await open()).toBe(false);
  });
});
