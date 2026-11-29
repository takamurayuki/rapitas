/**
 * plan-correspondence.test
 *
 * The sibling case matters most: parsePlanFiles adds every file's parent
 * directory, which would silently count unplanned neighbours as planned.
 */
import { describe, expect, test } from 'bun:test';
import { correspondPlan } from './plan-correspondence';

const plan = [
  '# 計画',
  '参考: `docs/reference.md` を読む。`bun test src/x.test.ts` を実行する。',
  '## 変更予定ファイル',
  '| ファイル | 内容 |',
  '| --- | --- |',
  '| `app/service/a.ts` | 変更 |',
  '| `app/service/b.ts` | 変更 |',
  '| `app/new-dir/` | 新規 |',
  '## リスク',
  '`other/mentioned.ts` には触れない。',
].join('\n');

describe('correspondPlan', () => {
  test('lists planned files not touched and touched files not planned, siblings included', () => {
    const result = correspondPlan(plan, [
      'app/service/a.ts',
      'app/service/sibling.ts',
      'app/new-dir/deep/c.ts',
    ]);

    expect(result.status).toBe('ok');
    expect(result.untouched).toEqual(['app/service/b.ts']);
    expect(result.unplanned).toEqual(['app/service/sibling.ts']);
  });

  test('reports a declared directory as untouched when nothing is below it', () => {
    expect(correspondPlan(plan, []).untouched).toContain('app/new-dir/');
  });

  test('without a changed-files section, uses file-like tokens and no parent directories', () => {
    const loose = '`app/service/a.ts` を直し、`TaskCard.tsx` も直す。`mock.module` は使わない。';
    const result = correspondPlan(loose, [
      'pkg/app/service/a.ts',
      'x/TaskCard.tsx',
      'app/service/z.ts',
    ]);

    expect(result.untouched).toEqual([]);
    expect(result.unplanned).toEqual(['app/service/z.ts']);
  });

  test('distinguishes no plan, a plan naming no file, and unreadable changes', () => {
    expect(correspondPlan(null, ['a.ts'])).toEqual({
      status: 'no_plan',
      untouched: [],
      unplanned: [],
    });
    expect(correspondPlan('  ', ['a.ts']).status).toBe('no_plan');
    expect(correspondPlan('ファイル名のない計画', ['a.ts']).status).toBe('no_files');
    expect(correspondPlan(plan, null)).toEqual({ status: 'unknown', untouched: [], unplanned: [] });
  });
});
