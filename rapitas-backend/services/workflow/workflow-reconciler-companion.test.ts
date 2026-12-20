/**
 * workflow-reconciler-companion.test
 *
 * Pins that the reconciler's own timers call the companion pass. Every DB call rejects, so the
 * heal passes running alongside do nothing.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger: noopLogger,
  createLogger: () => noopLogger,
}));
const rejecting: unknown = new Proxy(function () {}, {
  get: (_t, key) => (key === 'then' ? undefined : rejecting),
  apply: () => Promise.reject(new Error('no database in this test')),
});
mock.module('../../config/database', () => ({
  ensureDatabaseConnection: async () => {},
  prisma: rejecting,
}));

const { startWorkflowReconciler, stopWorkflowReconciler } = await import('./workflow-reconciler');

afterAll(() => stopWorkflowReconciler());

describe('startWorkflowReconciler(companion)', () => {
  test('整合の周回のタイマーが companion を呼ぶ', () => {
    const ticks: Array<() => void> = [];
    const realTimeout = globalThis.setTimeout;
    const realInterval = globalThis.setInterval;
    const capture = ((fn: () => void) => {
      ticks.push(fn);
      return 0;
    }) as unknown as typeof setTimeout;
    let calls = 0;
    try {
      globalThis.setTimeout = capture;
      globalThis.setInterval = capture as unknown as typeof setInterval;
      startWorkflowReconciler(async () => {
        calls++;
        throw new Error('companion failure must stay inside the tick');
      });
    } finally {
      globalThis.setTimeout = realTimeout;
      globalThis.setInterval = realInterval;
    }
    expect(ticks).toHaveLength(2);
    for (const tick of ticks) tick();
    expect(calls).toBe(2);
  });
});
