/**
 * task-split-section — how the daily report counts task splits and the
 * reasons a task was kept whole (task 1616).
 */
import { describe, expect, test } from 'bun:test';
import { TASK_FIT_CAUSES } from '../workflow/task-fit/task-fit-apply';
import {
  TASK_SPLIT_CAUSES,
  appendTaskSplitSection,
  formatTaskSplitSection,
  summarizeTaskSplits,
  type RawTaskSplitTransition,
} from './task-split-section';

const at = (n: number) => new Date(2026, 10, 29, 0, n);
let seq = 0;
const judged = (taskId: number, meta: Record<string, unknown>): RawTaskSplitTransition => ({
  taskId,
  cause: 'task_fit_judged',
  metadata: JSON.stringify(meta),
  createdAt: at(seq++),
});
const applied = (taskId: number, followUpTaskIds: unknown): RawTaskSplitTransition => ({
  taskId,
  cause: 'task_fit_split_applied',
  metadata: JSON.stringify({ followUpTaskIds }),
  createdAt: at(seq++),
});
const failed = (taskId: number): RawTaskSplitTransition => ({
  taskId,
  cause: 'task_fit_split_failed',
  metadata: JSON.stringify({ error: 'boom', followUpTaskIds: [] }),
  createdAt: at(seq++),
});

const summarize = (rows: RawTaskSplitTransition[]) => {
  const s = summarizeTaskSplits(rows);
  if (!s) throw new Error('expected a summary');
  return s;
};

describe('summarizeTaskSplits', () => {
  test('1: a split counts the source and its follow-ups once', () => {
    const s = summarize([applied(10, [20, 21]), judged(10, { result: 'split' })]);
    expect(s.splitTaskIds).toEqual([10]);
    expect(s.followUpTaskIds).toEqual([20, 21]);
    expect(s.kept).toEqual([]);
    expect(s.other).toBe(0);
  });

  test('2: two split rows for one task count one source, union of follow-ups', () => {
    const s = summarize([applied(10, [21, 20]), applied(10, [21, 22])]);
    expect(s.splitTaskIds).toEqual([10]);
    expect(s.followUpTaskIds).toEqual([20, 21, 22]);
  });

  test('3: a kept reason is grouped and its free text made table-safe', () => {
    const s = summarize([
      judged(12, { result: 'kept', keepReason: 'indivisible', keepReasonText: 'a|b\n改行' }),
    ]);
    expect(s.kept).toEqual([{ reason: 'indivisible', taskIds: [12], texts: ['a|b 改行'] }]);
    const md = formatTaskSplitSection(s);
    expect(md).toContain('| 分けられない（indivisible） | 1 | #12 | a\\|b 改行 |');
    expect(md).not.toContain('a|b');
    expect(md).not.toContain('b\n改行');
  });

  test('3b: long free text is cut at 60 characters', () => {
    const s = summarize([
      judged(12, { result: 'kept', keepReason: 'mechanical', keepReasonText: 'あ'.repeat(80) }),
    ]);
    expect(s.kept[0]!.texts[0]).toBe(`${'あ'.repeat(60)}…`);
  });

  test('4: kept without a reason is its own row', () => {
    const s = summarize([judged(13, { result: 'kept' })]);
    expect(s.kept).toEqual([{ reason: null, taskIds: [13], texts: [] }]);
    expect(formatTaskSplitSection(s)).toContain('| 理由の記録なし | 1 | #13 | — |');
  });

  test('4b: an unknown reason keeps its raw value as the label', () => {
    const s = summarize([judged(14, { result: 'kept', keepReason: 'brand_new' })]);
    expect(formatTaskSplitSection(s)).toContain('| brand_new | 1 | #14 | — |');
  });

  test('5: a later success beats an earlier failure', () => {
    const s = summarize([failed(11), applied(11, [30])]);
    expect(s.splitTaskIds).toEqual([11]);
    expect(s.failedTaskIds).toEqual([]);
  });

  test('6: a failure alone is counted with its number', () => {
    const s = summarize([failed(15), judged(16, { result: 'split_failed' })]);
    expect(s.failedTaskIds).toEqual([15, 16]);
    expect(formatTaskSplitSection(s)).toContain('分割の失敗: 2件（#15、#16）');
  });

  test('7: every other result lands in its count bucket', () => {
    const s = summarize([
      judged(1, { result: 'passed' }),
      judged(2, { result: 'stopped' }),
      judged(3, { result: 'adopted' }),
      judged(4, { result: 'unjudged' }),
      judged(5, { result: 'deferred' }),
      judged(6, { result: 'mystery' }),
      judged(7, {}),
      judged(8, { result: 'split' }),
    ]);
    expect([s.passed, s.legacy, s.deferred, s.other]).toEqual([1, 3, 1, 3]);
    const md = formatTaskSplitSection(s);
    expect(md).toContain('閾値未満: 1件');
    expect(md).toContain('目的の申告がない旧経路: 3件');
    expect(md).toContain('回答待ち: 1件');
    expect(md).toContain('その他: 3件');
  });

  test('8: the latest judgement of a task wins', () => {
    const s = summarize([
      judged(9, { result: 'kept', keepReason: 'indivisible' }),
      judged(9, { result: 'passed' }),
    ]);
    expect(s.kept).toEqual([]);
    expect(s.passed).toBe(1);
  });

  test('9: broken metadata never throws', () => {
    const s = summarize([
      { taskId: 17, cause: 'task_fit_split_applied', metadata: '{broken', createdAt: at(seq++) },
      applied(18, 'not-an-array'),
      { taskId: 19, cause: 'task_fit_judged', metadata: null, createdAt: at(seq++) },
    ]);
    expect(s.splitTaskIds).toEqual([17, 18]);
    expect(s.followUpTaskIds).toEqual([]);
    expect(s.other).toBe(1);
  });

  test('9b: object metadata is read as is', () => {
    const s = summarize([
      { taskId: 40, cause: 'task_fit_split_applied', metadata: { followUpTaskIds: [41] } },
    ]);
    expect(s.followUpTaskIds).toEqual([41]);
  });

  test.each(['plan_critic_failed', 'task_fit_split_declined'])(
    '10: 集計対象外の原因 %s は件数に加えない',
    (cause) => {
      const s = summarize([{ taskId: 1, cause, metadata: '{"result":"kept"}', createdAt: at(1) }]);
      expect(formatTaskSplitSection(s)).toContain('分割の判定はありませんでした。');
    },
  );

  test('11: no rows and a failed lookup read differently', () => {
    const empty = formatTaskSplitSection(summarizeTaskSplits([]));
    expect(empty).toContain('## タスクの分割');
    expect(empty).toContain('分割の判定はありませんでした。');
    expect(empty).toContain('人の回答による見送り');
    expect(summarizeTaskSplits(null)).toBeNull();
    const down = formatTaskSplitSection(null);
    expect(down).toContain('分割の記録を取得できませんでした。');
    expect(down).not.toContain('分割の判定はありませんでした。');
  });

  test('12: the cause list matches the task-fit writer', () => {
    expect([...TASK_SPLIT_CAUSES].sort()).toEqual(Object.values(TASK_FIT_CAUSES).sort());
  });
});

describe('formatTaskSplitSection', () => {
  test('lists counts, numbers and the note', () => {
    const md = formatTaskSplitSection(summarize([applied(10, [20, 21])]));
    expect(md).toContain('分割した元タスク 1件（#10）');
    expect(md).toContain('起票した後続タスク 2件（#20、#21）');
    expect(md).toContain('人の回答による見送り（分けずに進める）は記録がないため含みません。');
  });

  test('caps long number lists at 20', () => {
    const rows = Array.from({ length: 23 }, (_, i) => judged(100 + i, { result: 'kept' }));
    const md = formatTaskSplitSection(summarize(rows));
    expect(md).toContain('#119 ほか 3件');
    expect(md).not.toContain('#120');
  });

  test('appends after the body', () => {
    const out = appendTaskSplitSection('本文\n\n', summarizeTaskSplits([]));
    expect(out.startsWith('本文\n\n## タスクの分割')).toBe(true);
  });
});

// Task 1761: both free-text cells escape backslashes before pipes.
describe('formatTaskSplitSection cell escaping', () => {
  const head = 'a'.repeat(59);
  const render = (meta: Record<string, unknown>) =>
    formatTaskSplitSection(summarize([judged(12, { result: 'kept', ...meta })])).split('\n');

  test.each([
    ['a backslash', String.raw`a\b`, String.raw`a\\b`],
    ['a trailing backslash', '末尾\\', '末尾\\\\'],
    ['a backslash before a pipe', String.raw`a\|b`, String.raw`a\\\|b`],
    ['a pipe', 'a|b', String.raw`a\|b`],
    ['plain text', 'abc', 'abc'],
  ])('escapes %s in the explanation and in an unknown reason', (_name, text, expected) => {
    expect(render({ keepReason: 'indivisible', keepReasonText: text })).toContain(
      `| 分けられない（indivisible） | 1 | #12 | ${expected} |`,
    );
    expect(render({ keepReason: text })).toContain(`| ${expected} | 1 | #12 | — |`);
  });

  test('escapes a backslash left as the 60th character by the cut', () => {
    expect(render({ keepReason: 'indivisible', keepReasonText: `${head}\\zz` })).toContain(
      `| 分けられない（indivisible） | 1 | #12 | ${head}\\\\… |`,
    );
  });
});
