/**
 * repository-peers.parked.test
 *
 * Task 1600: a parked task holds no slot and runs nothing, yet its `queued`
 * item kept it a "running" peer of the other themes on the repository, so
 * their candidates kept being refused. A parked item is no peer; an unparked
 * item and a task in a slot still are.
 */
import { describe, expect, test } from 'bun:test';
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import { loadRepositoryPeerActiveTasks } from '../repository-peers';
import { buildParkResult } from '../parked-mark';

const PARKED = buildParkResult({
  kind: 'recheck',
  peerTaskIds: [1],
  peerPrNumbers: [],
  files: [],
  since: '2026-11-28T11:00:00.000Z',
  until: null,
  reason: 'test',
});

const THEMES = [
  { id: 1, workingDirectory: 'C:/Projects/rapitas' },
  { id: 49, workingDirectory: 'c:/projects/rapitas' },
];

function prisma(
  runs: Array<{ themeId: number; currentTaskId: number | null; companionTasksJson: string | null }>,
  items: Array<{ taskId: number; themeId: number; status: string; result: string | null }>,
): PrismaClient {
  return {
    theme: {
      findUnique: async (a: { where: { id: number } }) => THEMES.find((t) => t.id === a.where.id),
      findMany: async () => THEMES,
    },
    themeAutoRun: { findMany: async () => runs },
    workflowQueueItem: {
      findMany: async (a: { select?: Record<string, boolean> }) =>
        items.map((i) => (a.select?.result ? i : { taskId: i.taskId, themeId: i.themeId })),
    },
  } as unknown as PrismaClient;
}

const ids = (peers: Array<{ taskId: number }>) => peers.map((p) => p.taskId).sort((a, b) => a - b);

describe('loadRepositoryPeerActiveTasks — parked items', () => {
  test('a parked queued item of another theme is not a peer', async () => {
    const p = prisma([], [{ taskId: 90, themeId: 49, status: 'queued', result: PARKED }]);
    expect(await loadRepositoryPeerActiveTasks(p, 1)).toEqual([]);
  });

  test('unparked queued / running / waiting_approval items stay peers', async () => {
    const p = prisma(
      [],
      [
        { taskId: 90, themeId: 49, status: 'queued', result: PARKED },
        { taskId: 91, themeId: 49, status: 'queued', result: null },
        { taskId: 92, themeId: 49, status: 'running', result: null },
        { taskId: 93, themeId: 49, status: 'waiting_approval', result: null },
      ],
    );
    expect(ids(await loadRepositoryPeerActiveTasks(p, 1))).toEqual([91, 92, 93]);
  });

  test('a task in a slot is a peer even when its item carries a mark', async () => {
    const p = prisma(
      [{ themeId: 49, currentTaskId: 90, companionTasksJson: null }],
      [{ taskId: 90, themeId: 49, status: 'queued', result: PARKED }],
    );
    expect(ids(await loadRepositoryPeerActiveTasks(p, 1))).toEqual([90]);
  });
});
