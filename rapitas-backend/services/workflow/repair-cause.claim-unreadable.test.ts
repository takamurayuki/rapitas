/**
 * repair-cause.claim-unreadable.test
 *
 * A bounce whose only reason is "the claim could not be read" is about the
 * report's format, not the work (task 1799). The reasons are produced by the
 * validator itself, so the two cannot drift apart.
 */
import { describe, expect, test } from 'bun:test';
import { validateVerify } from './phase-output-validator';
import { classifyRepairCause } from './repair-cause';

const CLEAN = '# 検証レポート\n\n## テスト結果\n| unit | 3 passed |\n';
const WITH_FAILURE = `${CLEAN}\n- ❌ parseFoo のテストが3件失敗: null を返す\n`;

const REASONS = [
  ['申告なし', validateVerify(CLEAN).summary],
  ['申告が読めない', validateVerify(`${CLEAN}\n\`\`\`json:verify-claim\n{`).summary],
] as const;

describe.each(REASONS)('%s だけの差し戻し', (_name, reason) => {
  test('作業の失敗に数えない', () => {
    expect(classifyRepairCause({ reason, verifyContent: CLEAN }).kind).toBe('unfounded');
  });

  test('本文が無ければ unfounded', () => {
    expect(classifyRepairCause({ reason, verifyContent: null }).kind).toBe('unfounded');
  });

  test('作業の失敗が並べば capability', () => {
    expect(classifyRepairCause({ reason, verifyContent: WITH_FAILURE }).kind).toBe('capability');
  });

  test('他の指摘が連結された理由は通常の判定', () => {
    const joined = `${reason} [gate-check-failed] 機械の結果では test が失敗している`;
    expect(classifyRepairCause({ reason: joined, verifyContent: CLEAN }).kind).toBe('capability');
  });
});
