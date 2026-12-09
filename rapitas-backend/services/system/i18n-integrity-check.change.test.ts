/**
 * i18n-integrity-check.change.test
 *
 * Verifies the check is skipped (no git, no reads) while the guarded files and the HEAD
 * reflog are unchanged, and runs again when the fingerprint moves or the last run errored.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { checkAndHealAllMessagesFiles, resetI18nIntegritySignatures } from './i18n-integrity-check';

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
