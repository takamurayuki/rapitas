/**
 * prompt-evolution-worker の承認済み追記の取得テスト
 *
 * 段階適用(stagedTaskIds / stagedComplexityBands)を含む getApprovedRoleAddendum を検証する。
 * Own file — mock.module is process-global.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ComparisonRecord } from './comparison/prompt-comparison-types';
import {
  db,
  pendingRow,
  resetSupport,
  taskComplexityScores,
} from './prompt-evolution-worker.test-support';

const { getApprovedRoleAddendum } = await import('./prompt-evolution-worker');
const { writeComparisonRecord } = await import('./comparison/prompt-comparison-store');

beforeEach(resetSupport);

function comparisonRecord(overrides: Partial<ComparisonRecord> = {}): ComparisonRecord {
  return {
    promptEvolutionId: 1,
    role: 'implementer',
    modelName: 'claude-sonnet-5',
    budgetUsd: 2.5,
    createdAt: new Date(0).toISOString(),
    status: 'done',
    sampleTaskIds: [810, 812],
    arms: [],
    summary: null,
    knowledgeSnapshotHash: null,
    stagedTaskIds: null,
    stagedComplexityBands: null,
    ...overrides,
  };
}

describe('getApprovedRoleAddendum', () => {
  let tmpDir: string;
  let savedDataDir: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'rapitas-prompt-evolution-worker-'));
    savedDataDir = process.env.RAPITAS_DATA_DIR;
    process.env.RAPITAS_DATA_DIR = tmpDir;
  });

  afterEach(() => {
    if (savedDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
    else process.env.RAPITAS_DATA_DIR = savedDataDir;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('承認済み追記を返し、無ければnull', async () => {
    db.rows = [
      { ...pendingRow(1, 'implementer'), status: 'approved', afterPrompt: '追記テキスト' },
    ];
    expect(await getApprovedRoleAddendum('implementer')).toBe('追記テキスト');
    expect(await getApprovedRoleAddendum('planner')).toBeNull();
  });

  test('stagedTaskIds未設定(比較記録なし)なら全タスクに適用される', async () => {
    db.rows = [
      { ...pendingRow(1, 'implementer'), status: 'approved', afterPrompt: '追記テキスト' },
    ];
    expect(await getApprovedRoleAddendum('implementer', 810)).toBe('追記テキスト');
    expect(await getApprovedRoleAddendum('implementer', 999)).toBe('追記テキスト');
  });

  test('stagedTaskIdsが設定されていれば対象外タスクにはnullを返す', async () => {
    db.rows = [
      { ...pendingRow(1, 'implementer'), status: 'approved', afterPrompt: '追記テキスト' },
    ];
    writeComparisonRecord(comparisonRecord({ promptEvolutionId: 1, stagedTaskIds: [810, 812] }));

    expect(await getApprovedRoleAddendum('implementer', 810)).toBe('追記テキスト');
    expect(await getApprovedRoleAddendum('implementer', 811)).toBeNull();
  });

  test('段階適用の対象タスクが不明なら追記を注入しない', async () => {
    db.rows = [
      { ...pendingRow(1, 'implementer'), status: 'approved', afterPrompt: '追記テキスト' },
    ];
    writeComparisonRecord(comparisonRecord({ stagedTaskIds: [810] }));
    expect(await getApprovedRoleAddendum('implementer')).toBeNull();
  });

  test('対象リストが空ならタスクID省略でも段階適用を解除しない', async () => {
    db.rows = [
      { ...pendingRow(1, 'implementer'), status: 'approved', afterPrompt: '追記テキスト' },
    ];
    writeComparisonRecord(comparisonRecord({ stagedTaskIds: [] }));
    expect(await getApprovedRoleAddendum('implementer')).toBeNull();
    expect(await getApprovedRoleAddendum('implementer', 810)).toBeNull();
  });

  test('completed候補も段階適用の制限を維持する', async () => {
    db.rows = [
      { ...pendingRow(1, 'implementer'), status: 'completed', afterPrompt: '追記テキスト' },
    ];
    writeComparisonRecord(comparisonRecord({ stagedTaskIds: [810] }));
    expect(await getApprovedRoleAddendum('implementer')).toBeNull();
    expect(await getApprovedRoleAddendum('implementer', 810)).toBe('追記テキスト');
  });

  test('stagedComplexityBands: タスクの難度帯が一致すれば追記を返す', async () => {
    db.rows = [
      { ...pendingRow(1, 'implementer'), status: 'approved', afterPrompt: '追記テキスト' },
    ];
    writeComparisonRecord(comparisonRecord({ stagedComplexityBands: ['light', 'standard'] }));
    taskComplexityScores.set(810, { complexityScore: 20 }); // 20 -> light
    expect(await getApprovedRoleAddendum('implementer', 810)).toBe('追記テキスト');
  });

  test('stagedComplexityBands: タスクの難度帯が不一致ならnullを返す', async () => {
    db.rows = [
      { ...pendingRow(1, 'implementer'), status: 'approved', afterPrompt: '追記テキスト' },
    ];
    writeComparisonRecord(comparisonRecord({ stagedComplexityBands: ['comprehensive'] }));
    taskComplexityScores.set(810, { complexityScore: 20 }); // 20 -> light, not comprehensive
    expect(await getApprovedRoleAddendum('implementer', 810)).toBeNull();
  });

  test('stagedComplexityBands: 不正な形式(配列でない)ならフォールバックして絞り込みなし', async () => {
    db.rows = [
      { ...pendingRow(1, 'implementer'), status: 'approved', afterPrompt: '追記テキスト' },
    ];
    writeComparisonRecord(
      comparisonRecord({
        stagedComplexityBands: 'not-an-array' as unknown as string[],
      }),
    );
    taskComplexityScores.set(810, { complexityScore: 90 });
    expect(await getApprovedRoleAddendum('implementer', 810)).toBe('追記テキスト');
  });

  test('stagedComplexityBands未設定なら従来通り全タスクに適用される', async () => {
    db.rows = [
      { ...pendingRow(1, 'implementer'), status: 'approved', afterPrompt: '追記テキスト' },
    ];
    writeComparisonRecord(comparisonRecord({}));
    taskComplexityScores.set(810, { complexityScore: 90 });
    expect(await getApprovedRoleAddendum('implementer', 810)).toBe('追記テキスト');
    expect(await getApprovedRoleAddendum('implementer')).toBe('追記テキスト');
  });
});
