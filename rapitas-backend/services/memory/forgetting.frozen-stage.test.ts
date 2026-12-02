/**
 * forgetting frozen-stage テスト
 *
 * An entry folded into a merged entry (`validationMethod: merged_into:<id>`)
 * must not be lifted back by outcome reinforcement or touched by a penalty,
 * and a `stale`-marked entry may be reinforced but never back above dormant
 * (task 1607). Split from forgetting.test.ts, which is over the line limit.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Entry = {
  decayScore: number;
  validationStatus: string;
  validationMethod: string | null;
};

let entry: Entry | null = null;
const updateCalls: Array<{ where: { id: number }; data: Record<string, unknown> }> = [];

mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}));

mock.module('../../config/database', () => ({
  prisma: {
    knowledgeEntry: {
      findMany: () => Promise.resolve([]),
      findUnique: () => Promise.resolve(entry),
      update: (args: { where: { id: number }; data: Record<string, unknown> }) => {
        updateCalls.push(args);
        return Promise.resolve({});
      },
    },
    timelineEvent: { create: () => Promise.resolve({ id: 1 }) },
  },
}));

const { boostDecayOnAccess, penalizeOnFailure } = await import('./forgetting');

beforeEach(() => {
  entry = null;
  updateCalls.length = 0;
});

describe('merged-away entries are frozen', () => {
  test('boostDecayOnAccess does not update an entry merged into another', async () => {
    entry = { decayScore: 0.05, validationStatus: 'rejected', validationMethod: 'merged_into:42' };
    await boostDecayOnAccess(7, 0.3);
    expect(updateCalls).toHaveLength(0);
  });

  test('penalizeOnFailure does not update an entry merged into another', async () => {
    entry = { decayScore: 0.05, validationStatus: 'rejected', validationMethod: 'merged_into:42' };
    await penalizeOnFailure(7, 0.2);
    expect(updateCalls).toHaveLength(0);
  });

  test('an ordinary archived entry is still reinforced (only merged ones are frozen)', async () => {
    entry = { decayScore: 0.05, validationStatus: 'pending', validationMethod: null };
    await boostDecayOnAccess(7, 0.3);
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].data.forgettingStage).toBe('dormant');
  });
});

describe('stale entries stay at or below dormant', () => {
  test('a strong boost on a stale entry keeps it dormant', async () => {
    entry = { decayScore: 0.4, validationStatus: 'stale', validationMethod: 'stale_ref: src/x.ts' };
    await boostDecayOnAccess(7, 0.3);
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].data.forgettingStage).toBe('dormant');
    expect(updateCalls[0].data.decayScore as number).toBeLessThan(0.5);
  });

  test('a penalty on a stale entry still lowers it', async () => {
    entry = { decayScore: 0.4, validationStatus: 'stale', validationMethod: 'stale_ref: src/x.ts' };
    await penalizeOnFailure(7, 0.35);
    expect(updateCalls[0].data.forgettingStage).toBe('archived');
  });
});
