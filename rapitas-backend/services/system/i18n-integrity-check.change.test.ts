/**
 * i18n-integrity-check.change.test
 *
 * Verifies the check is skipped (no git, no reads) while the guarded files and the HEAD
 * commit are unchanged, and runs again when the fingerprint moves or the last run errored.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  checkAndHealAllMessagesFiles,
  checkAndHealMessagesFile,
  resetI18nIntegritySignatures,
} from './i18n-integrity-check';

const CWD = '/fake-repo-i18n-change';

function harness(signature: () => string | null, headFails = false) {
  const state = { headReads: 0 };
  const deps = {
    readSignature: async () => signature(),
    readHeadContent: async () => {
      state.headReads++;
      if (headFails) throw new Error('git failed');
      return '{"a":1}';
    },
    readWorkingContent: async () => '{"a":1}',
    writeWorkingContent: async () => {},
  };
  return { state, deps };
}

beforeEach(() => resetI18nIntegritySignatures());

describe('checkAndHealAllMessagesFiles change detection', () => {
  test('unchanged fingerprint: second run starts no git read', async () => {
    const h = harness(() => 'sig-1');
    await checkAndHealAllMessagesFiles(CWD, h.deps);
    expect(h.state.headReads).toBe(2);
    const second = await checkAndHealAllMessagesFiles(CWD, h.deps);
    expect(h.state.headReads).toBe(2);
    expect(Object.values(second)).toEqual(['ok', 'ok']);
  });

  test('changed fingerprint (file mtime or HEAD move) re-checks', async () => {
    let sig = 'sig-1';
    const h = harness(() => sig);
    await checkAndHealAllMessagesFiles(CWD, h.deps);
    sig = 'sig-2';
    await checkAndHealAllMessagesFiles(CWD, h.deps);
    expect(h.state.headReads).toBe(4);
  });

  test('unreadable fingerprint (null) always re-checks', async () => {
    const h = harness(() => null);
    await checkAndHealAllMessagesFiles(CWD, h.deps);
    await checkAndHealAllMessagesFiles(CWD, h.deps);
    expect(h.state.headReads).toBe(4);
  });

  test('an error result is not remembered and is retried', async () => {
    const h = harness(() => 'sig-1', true);
    const first = await checkAndHealAllMessagesFiles(CWD, h.deps);
    expect(Object.values(first)).toEqual(['error', 'error']);
    await checkAndHealAllMessagesFiles(CWD, h.deps);
    expect(h.state.headReads).toBe(4);
  });
});

describe('restore only from an unchanged decision', () => {
  const FILE = 'rapitas-frontend/messages/ja.json';
  const run = (workingReads: string[], headReads: string[]) => {
    const writes: string[] = [];
    const deps = {
      readSignature: async () => null,
      readHeadContent: async () => headReads.shift() ?? '{"a":1,"b":2}',
      readWorkingContent: async () => workingReads.shift() ?? '{"a":2}',
      writeWorkingContent: async (_c: string, _p: string, content: string) =>
        void writes.push(content),
    };
    return { writes, deps };
  };

  test('a pure-subtraction drift that stays the same is restored from HEAD', async () => {
    const { writes, deps } = run(['{"a":1}', '{"a":1}'], ['{"a":1,"b":2}', '{"a":1,"b":2}']);
    expect(await checkAndHealMessagesFile(CWD, FILE, deps)).toBe('healed');
    expect(writes).toEqual(['{"a":1,"b":2}']);
  });

  test('an edit landing between the decision and the write is NOT overwritten', async () => {
    const { writes, deps } = run(['{"a":1}', '{"a":2}'], ['{"a":1,"b":2}', '{"a":1,"b":2}']);
    expect(await checkAndHealMessagesFile(CWD, FILE, deps)).toBe('error');
    expect(writes).toEqual([]);
  });

  test('a HEAD that moved during the check is not restored from the old content either', async () => {
    const { writes, deps } = run(['{"a":1}', '{"a":1}'], ['{"a":1,"b":2}', '{"a":1,"b":2,"c":3}']);
    expect(await checkAndHealMessagesFile(CWD, FILE, deps)).toBe('error');
    expect(writes).toEqual([]);
  });
});
