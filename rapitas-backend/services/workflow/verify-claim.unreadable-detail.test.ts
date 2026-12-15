/**
 * verify-claim.unreadable-detail tests
 *
 * Pins the line positions and the spill of a claim block that is not valid JSON.
 */
import { describe, expect, test } from 'bun:test';
import { describeUnreadableClaim } from './verify-claim.unreadable-detail';

const GOOD =
  '{"version":1,"overall":"success","runId":"r","sha":"s","tests":{"ran":true,"failed":0,"passed":1},"criteria":[]}';

// The 1867 shape: `$'` expanded inside evidence, so the block closes early and the
// rest of the template follows the closing fence.
const BROKEN_1867 = [
  '# 検証レポート',
  '',
  '```json:verify-claim',
  '{"version":1,"overall":"success","criteria":[{"index":1,"status":"met","evidence":"grep \'^(<<<<<<<|>>>>>>>)( |$)|^=======,',
  '```',
  ' を実行。出力0件、exit 1（該当なし）。"},',
].join('\n');

describe('describeUnreadableClaim', () => {
  test('unreadable-detail: 1867 shape gives lines, spill and reason', () => {
    const d = describeUnreadableClaim(BROKEN_1867);
    expect(d).not.toBeNull();
    expect(d?.startLine).toBe(3);
    expect(d?.endLine).toBe(5);
    expect(d?.spill.startsWith('\n を実行。出力0件')).toBe(true);
    expect(d?.reason.length).toBeGreaterThan(0);
  });

  test('unreadable-detail: valid claim, no claim and other malformed kinds are null', () => {
    expect(describeUnreadableClaim(`# r\n\n\`\`\`json:verify-claim\n${GOOD}\n\`\`\`\n`)).toBeNull();
    expect(describeUnreadableClaim('# r\n\nno claim')).toBeNull();
    expect(describeUnreadableClaim('```json:verify-claim\n{"a":')).toBeNull(); // unclosed
    const two = '```json:verify-claim\n{bad\n```\n```json:verify-claim\n{bad\n```\n';
    expect(describeUnreadableClaim(two)).toBeNull(); // multiple
    expect(describeUnreadableClaim('```json:verify-claim\n[1]\n```\n')).toBeNull(); // not object
    expect(describeUnreadableClaim('```json:verify-claim\n{"version":2}\n```\n')).toBeNull(); // type
  });

  test('unreadable-detail: empty block is unreadable', () => {
    const d = describeUnreadableClaim('```json:verify-claim\n```\n');
    expect(d).not.toBeNull();
    expect(d?.startLine).toBe(1);
    expect(d?.endLine).toBe(2);
  });

  test('unreadable-detail: spill is capped at 200 chars', () => {
    const at = (n: number) =>
      describeUnreadableClaim(`\`\`\`json:verify-claim\n{x\n\`\`\`${'a'.repeat(n)}`);
    expect(at(200)?.spill).toHaveLength(200);
    expect(at(201)?.spill).toHaveLength(200);
    expect(at(5)?.spill).toBe('aaaaa');
  });

  test('unreadable-detail: spill after closing fence', () => {
    expect(describeUnreadableClaim('```json:verify-claim\n{x\n```\n')?.spill).toBe('\n');
    expect(describeUnreadableClaim('```json:verify-claim\n{x\n```')?.spill).toBe('');
  });

  test('unreadable-detail: japanese spill is kept intact', () => {
    const d = describeUnreadableClaim(
      `\`\`\`json:verify-claim\n{x\n\`\`\`${'あ'.repeat(150)}${'😀'.repeat(100)}`,
    );
    expect(Array.from(d?.spill ?? '')).toHaveLength(200);
    expect(d?.spill.endsWith('😀')).toBe(true);
    expect(d?.spill.includes('�')).toBe(false);
  });

  test('unreadable-detail: CRLF line numbers', () => {
    const lf = describeUnreadableClaim(BROKEN_1867);
    const crlf = describeUnreadableClaim(BROKEN_1867.replace(/\n/g, '\r\n'));
    expect(crlf?.startLine).toBe(lf?.startLine);
    expect(crlf?.endLine).toBe(lf?.endLine);
  });
});
