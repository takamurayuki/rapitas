/** 台帳の解除漏れを期限と警告で観測できることを固定する。 */
import { beforeEach, expect, mock, test } from 'bun:test';
const warn = mock(() => {});
mock.module('../../../config/logger', () => ({ createLogger: () => ({ warn }) }));
const {
  registerExecution,
  getLedgerTaskIds,
  getLedgerRegistrations,
  resetExecutionLedger,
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
