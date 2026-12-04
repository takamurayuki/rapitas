/**
 * task-iteration-budget.boundary.test
 *
 * 自動生成ファイル — 手動編集不可。再生成: `bun run gen:boundary-tests`
 * ソース: scripts/gen-resolver-boundary-tests.ts
 *
 * 境界値テストの契約: 全対象関数は edge 入力で reject せず、null を返すこと。
 */

import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { ID_EDGES } from '../../tests/helpers/boundary-values';

// HACK(agent): bun:test の mock.module はプロセスグローバルなため、
// 全エクスポートをミラーしないとバレルが "export not found" をスローする。
const mockWorkflowTransitionFindFirst = mock(() => Promise.resolve(null)) as ReturnType<
  typeof mock
>;
const mockActivityLogFindFirst = mock(() => Promise.resolve(null)) as ReturnType<typeof mock>;

mock.module('../../config/database', () => ({
  prisma: {
    workflowTransition: { findFirst: mockWorkflowTransitionFindFirst },
    activityLog: { findFirst: mockActivityLogFindFirst },
  },
  ensureDatabaseConnection: () => Promise.resolve(),
}));

mock.module('../../config/logger', () => {
  const noopLogger = {
    info: () => {},
    error: () => {},
    warn: () => {},
    debug: () => {},
    fatal: () => {},
  };
  return {
    createLogger: () => noopLogger,
    logger: noopLogger,
    getBackendLogFilePath: () => '/tmp/backend.log',
  };
});

const { resolveIterationWindowStart } = await import('./task-iteration-budget');

beforeEach(() => {
  mockWorkflowTransitionFindFirst.mockReset();
  mockWorkflowTransitionFindFirst.mockResolvedValue(null);
  mockActivityLogFindFirst.mockReset();
  mockActivityLogFindFirst.mockResolvedValue(null);
});

// ---------------------------------------------------------------------------
// resolveIterationWindowStart 境界値テスト
// ---------------------------------------------------------------------------
describe('resolveIterationWindowStart 境界値テスト', () => {
  test.each(ID_EDGES.map((bc) => bc.value))(
    'prisma が null を返すとき %p は null を返すこと',
    async (edge) => {
      const result = await resolveIterationWindowStart(edge);
      expect(result).toBeNull();
    },
  );

  test.each(ID_EDGES.map((bc) => bc.value))(
    'prisma が reject するとき %p でも null を返すこと',
    async (edge) => {
      mockWorkflowTransitionFindFirst.mockRejectedValueOnce(new Error('DB error'));
      mockActivityLogFindFirst.mockRejectedValueOnce(new Error('DB error'));
      const result = await resolveIterationWindowStart(edge);
      expect(result).toBeNull();
    },
  );
});
