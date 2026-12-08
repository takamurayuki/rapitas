/**
 * next-up-needs-action-log テスト
 *
 * カードの「要対応」の判定は計算した場で消え、後から理由を確かめられなかった
 * （2026-12-08 03:39〜03:42、1848 が再起動をまたいで一時「要対応」と出た）。
 * 判定が変わった時点の入力を記録することを、ケースの表で固定する。
 */
import { describe, expect, test } from 'bun:test';
import { createNeedsActionRecorder, RESTART_WINDOW_MS } from './next-up-needs-action-log';
import type { NextUpWaitInput, NextUpWaitReason } from './next-up-wait-reason';

const NOW = Date.parse('2026-12-08T03:41:30+09:00');

function input(over: Partial<NextUpWaitInput> = {}): NextUpWaitInput {
  return {
    taskId: 1848,
    ownItem: { status: 'queued', updatedAt: NOW - 33 * 60_000, createdAt: NOW - 70 * 60_000 },
    lastAgentEndedAt: NOW - 2 * 60_000,
    executingTaskIds: new Set([1732]),
    holders: [{ taskId: 1732, status: 'running', updatedAt: NOW - 60_000 }],
    slotLimit: 2,
    restartWaitStartedAt: null,
    now: NOW,
    ...over,
  };
}

function reason(kind: NextUpWaitReason['kind'], needsAction: boolean): NextUpWaitReason {
  return { kind, blockingTaskIds: [], since: null, needsAction };
}

/** Recorder with a captured logger; uptime is long unless a test says otherwise. */
function setup(uptimeMs = 60 * 60_000) {
  const lines: Array<{ obj: Record<string, unknown>; msg: string }> = [];
  const log = { warn: (obj: Record<string, unknown>, msg: string) => lines.push({ obj, msg }) };
  const record = createNeedsActionRecorder(log, () => uptimeMs);
  return { lines, record };
}

describe('createNeedsActionRecorder', () => {
  test('records the inputs when a card first turns to 要対応', () => {
    const { lines, record } = setup();
    record(input(), reason('dispatch_pending', true));
    expect(lines).toHaveLength(1);
    const { obj, msg } = lines[0];
    expect(msg).toContain('needs action');
    expect(obj).toMatchObject({
      taskId: 1848,
      kind: 'dispatch_pending',
      needsAction: true,
      ownItemStatus: 'queued',
      ownItemUpdatedAt: new Date(NOW - 33 * 60_000).toISOString(),
      ownItemCreatedAt: new Date(NOW - 70 * 60_000).toISOString(),
      lastAgentEndedAt: new Date(NOW - 2 * 60_000).toISOString(),
      restartWaitStartedAt: null,
      slotLimit: 2,
      processUptimeMs: 60 * 60_000,
    });
    expect(obj.holders).toEqual([
      {
        taskId: 1732,
        status: 'running',
        updatedAt: new Date(NOW - 60_000).toISOString(),
        executing: true,
      },
    ]);
  });

  test('does not repeat while the same judgment holds (the card polls every few seconds)', () => {
    const { lines, record } = setup();
    record(input(), reason('dispatch_pending', true));
    record(input(), reason('dispatch_pending', true));
    record(input(), reason('dispatch_pending', true));
    expect(lines).toHaveLength(1);
  });

  test('records again when the kind behind 要対応 changes', () => {
    const { lines, record } = setup();
    record(input(), reason('dispatch_pending', true));
    record(input(), reason('preparing', true));
    expect(lines.map((l) => l.obj.kind)).toEqual(['dispatch_pending', 'preparing']);
  });

  test('records when 要対応 clears, and again if it returns', () => {
    const { lines, record } = setup();
    record(input(), reason('dispatch_pending', true));
    record(input(), reason('preparing', false));
    record(input(), reason('dispatch_pending', true));
    expect(lines.map((l) => l.msg)).toEqual([
      expect.stringContaining('needs action'),
      expect.stringContaining('cleared'),
      expect.stringContaining('needs action'),
    ]);
  });

  test('an agent starting (no reason) clears 要対応', () => {
    const { lines, record } = setup();
    record(input(), reason('between_phases', true));
    record(input(), null);
    expect(lines).toHaveLength(2);
    expect(lines[1].msg).toContain('cleared');
    expect(lines[1].obj).toMatchObject({ kind: 'executing', needsAction: false });
  });

  test('away from a restart, a judgment that is not 要対応 is not recorded', () => {
    const { lines, record } = setup();
    record(input(), reason('preparing', false));
    record(input(), reason('between_phases', false));
    expect(lines).toHaveLength(0);
  });

  test('during a restart wait, every change of judgment is recorded', () => {
    const { lines, record } = setup();
    const waiting = input({ restartWaitStartedAt: NOW - 3 * 60_000 });
    record(waiting, reason('between_phases', false));
    record(waiting, reason('restart_wait', false));
    expect(lines.map((l) => l.obj.kind)).toEqual(['between_phases', 'restart_wait']);
    expect(lines[0].obj.restartWaitStartedAt).toBe(new Date(NOW - 3 * 60_000).toISOString());
    expect(lines[0].msg).toContain('restart');
  });

  test('just after the process started, every change of judgment is recorded', () => {
    const { lines, record } = setup(RESTART_WINDOW_MS - 1);
    record(input(), reason('dispatch_pending', false));
    record(input(), reason('preparing', false));
    expect(lines).toHaveLength(2);
    expect(lines[0].obj.processUptimeMs).toBe(RESTART_WINDOW_MS - 1);
  });

  test('once the restart window has passed, only 要対応 changes are recorded', () => {
    const { lines, record } = setup(RESTART_WINDOW_MS + 1);
    record(input(), reason('preparing', false));
    expect(lines).toHaveLength(0);
  });

  test('tasks are tracked separately', () => {
    const { lines, record } = setup();
    record(input({ taskId: 1848 }), reason('dispatch_pending', true));
    record(input({ taskId: 1732 }), reason('dispatch_pending', true));
    expect(lines.map((l) => l.obj.taskId)).toEqual([1848, 1732]);
  });
});
