/**
 * task-iteration-budget-active-clock test
 *
 * Case table for the time axis: only time an execution actually worked counts,
 * never the waits between or inside executions (task 1774).
 */
import { describe, expect, test } from 'bun:test';
import {
  executionWorkedMs,
  totalWorkedMs,
  workedUpperBoundMs,
  type ExecutionSegment,
  type TimedExecutionRow,
} from './task-iteration-budget-active-clock';
import { resolveIterationBudgetState } from './task-iteration-budget';

const M = 60_000;
const H = 60 * M;
const W = 1_000 * H;
/** Hours after the window start. */
const at = (hours: number) => W + Math.round(hours * H);

type Spec = {
  status?: string;
  start?: number | null;
  end?: number;
  beat?: number;
  exec?: number;
  segments?: ExecutionSegment[];
};

const seg = (startHour: number, carriedMs: number, baseMs = 0): ExecutionSegment => ({
  segmentStartMs: at(startHour),
  carriedMs,
  baseMs,
});

function build(specs: Spec[]) {
  const rows: TimedExecutionRow[] = [];
  const segments = new Map<number, ExecutionSegment[]>();
  specs.forEach((s, i) => {
    const id = i + 1;
    rows.push({
      id,
      status: s.status ?? 'completed',
      startedAtMs: s.start === null ? null : at(s.start ?? 0),
      completedAtMs: s.end === undefined ? null : at(s.end),
      heartbeatAtMs: s.beat === undefined ? null : at(s.beat),
      executionTimeMs: s.exec ?? null,
    });
    if (s.segments) segments.set(id, s.segments);
  });
  return { rows, segments };
}

function halts(workedMs: number, nowMs: number): boolean {
  const state = resolveIterationBudgetState({
    nowMs,
    windowStartMs: W,
    activeClockStartMs: nowMs - workedMs,
    spentUsd: 0,
    attemptsInWindow: 1,
    repeatLoop: null,
    statusRepeatCount: 0,
  });
  return state.haltReason === 'budget_time_exceeded';
}

const CASES: Array<[string, Spec[], number, boolean]> = [
  [
    '1: 1718 の形（3実行・合計約10分・間が13.6時間と23.9時間）は止まらない',
    [
      { start: 0, end: 2 / 60, exec: 2 * M },
      { start: 13.6, end: 13.6 + 1 / 60, exec: M },
      { start: 37.5, end: 37.6, exec: 6 * M },
    ],
    37.7,
    false,
  ],
  [
    '2: 完了行の合計がちょうど24時間なら止まる',
    [
      { start: 0, end: 12, exec: 12 * H },
      { start: 20, end: 32, exec: 12 * H },
    ],
    40,
    true,
  ],
  [
    '3: 合計が24時間に1ms足りなければ止まらない',
    [
      { start: 0, end: 12, exec: 12 * H },
      { start: 20, end: 32, exec: 12 * H - 1 },
    ],
    40,
    false,
  ],
  [
    '4: 開始から終了まで30時間でも実行時間が10分なら止まらない',
    [{ start: 0, end: 30, exec: 10 * M }],
    31,
    false,
  ],
  [
    '5: 中断の回収（時間なし）は heartbeat までを数える',
    [{ status: 'interrupted', start: 0, beat: 5 / 60, end: 30 }],
    31,
    false,
  ],
  [
    '6: 打ち切り（時間なし）で終端が25時間後なら止まる',
    [{ status: 'failed', start: 0, beat: 25, end: 25 }],
    26,
    true,
  ],
  [
    '7: completedAt のほうが早ければそこまで',
    [{ status: 'failed', start: 0, end: 5 / 60, beat: 30 }],
    31,
    false,
  ],
  ['8: 実行中（時間なし）は heartbeat まで数える', [{ status: 'running', beat: 25 }], 25, true],
  ['9: 実行中で heartbeat も無ければ現在まで', [{ status: 'running' }], 25, true],
  [
    '10: 実行中で heartbeat が1hなら現在が30hでも止まらない',
    [{ status: 'running', beat: 1 }],
    30,
    false,
  ],
  [
    '11: 再開して実行中の区間を足して24時間なら止まる',
    [{ status: 'running', exec: H, beat: 63, segments: [seg(40, H, H)] }],
    63,
    true,
  ],
  [
    '12: 同じ形で合計23時間なら止まらない',
    [{ status: 'running', exec: H, beat: 62, segments: [seg(40, H, H)] }],
    62,
    false,
  ],
  [
    '13: 再開後に停止した行は再開前と最後の区間を数え、間の空きは数えない',
    [{ status: 'cancelled', beat: 104, end: 104, segments: [seg(100, 20 * H)] }],
    105,
    true,
  ],
  [
    '14: 再開後の正常終了は二重に数えない',
    [{ exec: 23 * H, end: 43, beat: 43, segments: [seg(40, 20 * H, 20 * H)] }],
    44,
    false,
  ],
  [
    '15: 再開後の例外終了は待ち時間込みの値を区間の長さで抑える',
    [{ status: 'failed', exec: 30 * H, end: 30, beat: 30, segments: [seg(29.9, 5 * M)] }],
    31,
    false,
  ],
  [
    '16: 区間の開始より古い heartbeat は carriedMs だけを数える',
    [{ status: 'running', beat: 39, segments: [seg(40, 2 * H)] }],
    70,
    false,
  ],
  [
    '17: 窓の前に始まった行も窓内の区間は数える',
    [{ status: 'running', start: -10, beat: 25, segments: [seg(1, 5 * H)] }],
    25,
    true,
  ],
  ['18: 実行0件は止まらない', [], 400, false],
  ['18: startedAt の無い行は止まらない', [{ status: 'running', start: null }], 400, false],
  [
    '同じ区切りが二重に記録されても合計は増えない（合計23時間のまま）',
    [{ status: 'running', exec: H, beat: 62, segments: [seg(40, H, H), seg(40, H, H)] }],
    62,
    false,
  ],
  [
    '窓の前から続く区間は窓の起点からだけ数える',
    [{ status: 'running', start: -50, beat: 23, segments: [seg(-30, H)] }],
    23,
    false,
  ],
  [
    '窓の前に始まり区間の無い行は数えない',
    [{ status: 'running', start: -50, beat: 30 }],
    30,
    false,
  ],
  [
    '回答待ちで時間の無い行は heartbeat まで',
    [{ status: 'waiting_for_input', beat: 0.1 }],
    90,
    false,
  ],
];

describe('time axis: only worked time counts', () => {
  test.each(CASES)('%s', (_name, specs, nowHour, expected) => {
    const { rows, segments } = build(specs);
    const now = at(nowHour);
    const worked = totalWorkedMs(rows, segments, now, W);
    expect(halts(worked, now)).toBe(expected);
    // The cheap bound decides whether segments are read at all, so it must never be lower.
    expect(workedUpperBoundMs(rows, now, W)).toBeGreaterThanOrEqual(worked);
  });

  test.each<[string, Spec, number, number]>([
    [
      '14: 再開後の正常終了',
      { exec: 23 * H, end: 43, segments: [seg(40, 20 * H, 20 * H)] },
      44,
      23 * H,
    ],
    [
      '15: 再開後の例外終了',
      { status: 'failed', exec: 30 * H, end: 30, segments: [seg(29.9, 5 * M)] },
      31,
      11 * M,
    ],
    ['16: 古い heartbeat', { status: 'running', beat: 39, segments: [seg(40, 2 * H)] }, 70, 2 * H],
    ['18: startedAt なし', { status: 'running', start: null }, 400, 0],
    ['終端の無い終了行', { status: 'interrupted' }, 400, 0],
  ])('作業時間の値 %s', (_name, spec, nowHour, expected) => {
    const { rows, segments } = build([spec]);
    expect(executionWorkedMs(rows[0]!, segments.get(1) ?? [], at(nowHour))).toBe(expected);
  });
});

describe('resolveIterationBudgetState — without an active clock', () => {
  test('falls back to the window start', () => {
    const state = resolveIterationBudgetState({
      nowMs: at(30),
      windowStartMs: W,
      spentUsd: 0,
      attemptsInWindow: 1,
      repeatLoop: null,
      statusRepeatCount: 0,
    });
    expect(state).toMatchObject({ shouldHalt: true, haltReason: 'budget_time_exceeded' });
  });
});
