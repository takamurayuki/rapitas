/** 台帳の解除漏れを期限と警告で観測できることを固定する。 */
import { beforeEach, expect, mock, test } from 'bun:test';
const warn = mock(() => {});
mock.module('../../../config/logger', () => ({ createLogger: () => ({ warn }) }));
const {
  registerExecution,
  getLedgerTaskIds,
  getLedgerRegistrations,
  resetExecutionLedger,
  abandonExecutions,
  getAbandonedAt,
  registerExecutionHold,
  LEDGER_ENTRY_MAX_AGE_MS,
} = await import('./execution-ledger');
beforeEach(() => {
  resetExecutionLedger();
  warn.mockClear();
});
test('6時間ちょうどで除外し警告は一度だけ残す', () => {
  registerExecution(51, 1000);
  expect(getLedgerTaskIds(1000 + LEDGER_ENTRY_MAX_AGE_MS - 1)).toEqual([51]);
  expect(warn).not.toHaveBeenCalled();
  expect(getLedgerTaskIds(1000 + LEDGER_ENTRY_MAX_AGE_MS)).toEqual([]);
  expect(getLedgerTaskIds(1001 + LEDGER_ENTRY_MAX_AGE_MS)).toEqual([]);
  expect(warn).toHaveBeenCalledTimes(1);
});

test('登録の読み取りは同じタスクの登録をすべて時刻付きで返し、解除後は消える', () => {
  expect(getLedgerRegistrations(1000)).toEqual([]);
  const first = registerExecution(52, 1000);
  const second = registerExecution(52, 2000);
  expect(getLedgerRegistrations(3000)).toEqual([
    { taskId: 52, registeredAt: 1000 },
    { taskId: 52, registeredAt: 2000 },
  ]);
  first();
  expect(getLedgerRegistrations(3000)).toEqual([{ taskId: 52, registeredAt: 2000 }]);
  second();
  expect(getLedgerRegistrations(3000)).toEqual([]);
});

test('登録の読み取りは6時間ちょうどで除外し、警告も警告済みの印も変えない', () => {
  registerExecution(53, 1000);
  expect(getLedgerRegistrations(1000 + LEDGER_ENTRY_MAX_AGE_MS - 1)).toHaveLength(1);
  expect(getLedgerRegistrations(1000 + LEDGER_ENTRY_MAX_AGE_MS)).toEqual([]);
  expect(warn).not.toHaveBeenCalled();
  // 診断の読み取りが先でも、件数側の警告は一度出る。
  expect(getLedgerTaskIds(1000 + LEDGER_ENTRY_MAX_AGE_MS)).toEqual([]);
  expect(warn).toHaveBeenCalledTimes(1);
});

test('放棄の印はそのタスクの現在の登録だけに付き、再試行の登録があれば放棄時刻を返さない', () => {
  expect(getAbandonedAt(54, 1000)).toBeNull();
  const old = registerExecution(54, 1000);
  registerExecution(55, 1000);
  abandonExecutions(54, 2000);
  expect(getAbandonedAt(54, 2000)).toBe(2000);
  expect(getAbandonedAt(55, 2000)).toBeNull();
  // 登録そのものは残る。
  expect(getLedgerTaskIds(2000)).toEqual([54, 55]);
  const retry = registerExecution(54, 3000);
  expect(getAbandonedAt(54, 3000)).toBeNull();
  retry();
  expect(getAbandonedAt(54, 3000)).toBe(2000);
  old();
  expect(getAbandonedAt(54, 3000)).toBeNull();
});

test('登録が無いタスクを放棄しても何も残らない', () => {
  abandonExecutions(56, 1000);
  expect(getAbandonedAt(56, 1000)).toBeNull();
  expect(getLedgerTaskIds(1000)).toEqual([]);
});

test('保持登録は処理中だけ数え、終了後は警告なく消える', () => {
  let active = true;
  registerExecutionHold(57, () => active, 1000);
  expect(getLedgerTaskIds(2000)).toEqual([57]);
  expect(getLedgerRegistrations(2000)).toEqual([{ taskId: 57, registeredAt: 1000 }]);
  expect(getAbandonedAt(57, 2000)).toBe(1000);
  active = false;
  expect(getLedgerRegistrations(2000)).toEqual([]);
  expect(getAbandonedAt(57, 2000)).toBeNull();
  expect(getLedgerTaskIds(1000 + LEDGER_ENTRY_MAX_AGE_MS)).toEqual([]);
  expect(warn).not.toHaveBeenCalled();
});

test('処理が続く保持登録は6時間を過ぎても失効しない', () => {
  registerExecutionHold(58, () => true, 1000);
  for (const now of [LEDGER_ENTRY_MAX_AGE_MS - 1, LEDGER_ENTRY_MAX_AGE_MS, 4e8]) {
    expect(getLedgerTaskIds(1000 + now)).toEqual([58]);
    expect(getLedgerRegistrations(1000 + now)).toEqual([{ taskId: 58, registeredAt: 1000 }]);
    expect(getAbandonedAt(58, 1000 + now)).toBe(1000);
  }
});

test('処理が無い保持登録は6時間まで残り、後から始まった処理を数える', () => {
  let active = false;
  registerExecutionHold(59, () => active, 1000);
  expect(getLedgerTaskIds(1000 + LEDGER_ENTRY_MAX_AGE_MS - 1)).toEqual([]);
  active = true;
  expect(getLedgerTaskIds(1000 + LEDGER_ENTRY_MAX_AGE_MS - 1)).toEqual([59]);
  active = false;
  expect(getLedgerTaskIds(1000 + LEDGER_ENTRY_MAX_AGE_MS)).toEqual([]);
  // 6時間で片付けた後は、同じタスクの処理でも戻らない。
  active = true;
  expect(getLedgerTaskIds(1000 + LEDGER_ENTRY_MAX_AGE_MS)).toEqual([]);
  expect(warn).not.toHaveBeenCalled();
});
