/**
 * validation.test
 *
 * Verifies revalidatePendingBacklog: oldest pending entries are re-run through
 * validateEntry, the sweep budget bounds the fetch, archived entries are
 * excluded, and a single failing entry doesn't halt the sweep. Also covers
 * validateEntry's 'skipped' outcome for a KnowledgeEntry deleted before its
 * queued validate task ran. Own file — mock.module is process-global.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { notLearnedPreference } from '../assistant/preferences/preference-guard';

const noopLogger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noopLogger }));

// Empty vector results → validateEntry's duplicate/conflict stages are skipped
// and every reachable entry falls through to 'validated'.
mock.module('./rag/search', () => ({
  vectorSearch: mock(async () => {
    beforeVectorResult?.();
    return [];
  }),
}));

const sendAIMessage = mock(() => Promise.resolve({ content: 'CONSISTENT' }));
mock.module('../../utils/ai-client', () => ({ sendAIMessage }));

interface PendingEntry {
  id: number;
  title: string;
  content: string;
  contentHash: string;
  validationStatus: string;
  sourceType?: string;
  entryVersion?: number;
  forgettingStage: string;
}

let pendingEntries: PendingEntry[] = [];
/** Entry ids findUnique should pretend don't exist (forces validateEntry to return 'skipped'). */
let missingIds: number[] = [];
let beforeVectorResult: (() => void) | undefined;
const entryUpdates: Array<{ id: number; status: string }> = [];
const findManyArgs: Array<{ where: Record<string, unknown>; take?: number }> = [];

mock.module('../../config/database', () => ({
  prisma: {
    knowledgeEntry: {
      findMany: mock((args: { where: Record<string, unknown>; take?: number }) => {
        findManyArgs.push(args);
        const take = args.take ?? pendingEntries.length;
        return Promise.resolve(pendingEntries.slice(0, take).map((e) => ({ id: e.id })));
      }),
      findUnique: mock((args: { where: { id: number } }) => {
        if (missingIds.includes(args.where.id)) return Promise.resolve(null);
        const row = pendingEntries.find((e) => e.id === args.where.id);
        return Promise.resolve(row ? { ...row } : null);
      }),
      // No hash duplicates in these tests — every entry is unique.
      findFirst: mock(() => Promise.resolve(null)),
      update: mock((args: { where: { id: number }; data: { validationStatus?: string } }) => {
        if (args.data.validationStatus) {
          entryUpdates.push({ id: args.where.id, status: args.data.validationStatus });
        }
        return Promise.resolve({});
      }),
      updateMany: mock(
        ({
          where,
          data,
        }: {
          where: {
            id: number;
            entryVersion: number;
            contentHash: string;
            validationStatus: { not: string };
          };
          data: { validationStatus: string };
        }) => {
          const row = pendingEntries.find((e) => e.id === where.id);
          if (
            !row ||
            row.entryVersion !== where.entryVersion ||
            row.contentHash !== where.contentHash ||
            row.validationStatus === where.validationStatus.not
          )
            return Promise.resolve({ count: 0 });
          row.validationStatus = data.validationStatus;
          entryUpdates.push({ id: row.id, status: row.validationStatus });
          return Promise.resolve({ count: 1 });
        },
      ),
    },
  },
}));

const { revalidatePendingBacklog, validateEntry } = await import('./validation');

function pending(id: number): PendingEntry {
  return {
    id,
    title: `entry-${id}`,
    content: `content-${id}`,
    contentHash: `hash-${id}`,
    validationStatus: 'pending',
    forgettingStage: 'active',
  };
}

beforeEach(() => {
  pendingEntries = [];
  missingIds = [];
  beforeVectorResult = undefined;
  entryUpdates.length = 0;
  findManyArgs.length = 0;
  sendAIMessage.mockClear();
});

describe('revalidatePendingBacklog', () => {
  test('validates each pending entry and reports outcome counts', async () => {
    pendingEntries = [pending(1), pending(2), pending(3)];

    const result = await revalidatePendingBacklog();
    expect(result.examined).toBe(3);
    expect(result.validated).toBe(3);
    expect(result.failed).toBe(0);
    expect(entryUpdates).toEqual([
      { id: 1, status: 'validated' },
      { id: 2, status: 'validated' },
      { id: 3, status: 'validated' },
    ]);
  });

  test('passes the budget as the fetch limit and excludes archived entries', async () => {
    pendingEntries = [pending(1), pending(2), pending(3)];

    const result = await revalidatePendingBacklog(2);
    expect(result.examined).toBe(2);
    expect(findManyArgs[0].take).toBe(2);
    expect(findManyArgs[0].where).toEqual({
      validationStatus: 'pending',
      forgettingStage: { not: 'archived' },
      // Learned preferences wait for the user, never for this sweep (task 1802).
      AND: [notLearnedPreference()],
    });
  });

  test('a missing entry is counted as skipped and does not halt the sweep', async () => {
    pendingEntries = [pending(1), pending(2), pending(3)];
    missingIds = [2]; // validateEntry returns 'skipped' instead of throwing

    const result = await revalidatePendingBacklog();
    expect(result.examined).toBe(3);
    expect(result.validated).toBe(2);
    expect(result.skipped).toBe(1);
    expect(result.failed).toBe(0);
    expect(entryUpdates.map((u) => u.id)).toEqual([1, 3]);
  });

  test('empty backlog is a no-op', async () => {
    const result = await revalidatePendingBacklog();
    expect(result).toEqual({
      examined: 0,
      validated: 0,
      rejected: 0,
      conflict: 0,
      skipped: 0,
      failed: 0,
    });
  });
});

describe('validateEntry', () => {
  test.each(['revoke', 'update'])('検証途中の %s で旧版の判定を書き込まない', async (change) => {
    const row = { ...pending(1), sourceType: 'supervisor_lesson', entryVersion: 1 };
    pendingEntries = [row];
    beforeVectorResult = () => {
      if (change === 'revoke') row.validationStatus = 'rejected';
      else row.entryVersion += 1;
    };
    expect((await validateEntry(1)).status).toBe('skipped');
    expect(entryUpdates).toEqual([]);
  });

  test('取り消した教訓を再検証しても採用状態に戻さない', async () => {
    pendingEntries = [
      { ...pending(1), sourceType: 'supervisor_lesson', validationStatus: 'rejected' },
    ];
    expect((await validateEntry(1)).status).toBe('skipped');
    expect(entryUpdates).toEqual([]);
  });

  test('returns skipped without throwing when the target KnowledgeEntry is missing', async () => {
    missingIds = [1];

    const result = await validateEntry(1);

    expect(result.status).toBe('skipped');
    expect(result.reason).toContain('見つかりません');
  });
});
