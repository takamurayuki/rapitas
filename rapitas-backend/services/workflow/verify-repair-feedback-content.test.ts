/**
 * verify-repair-feedback-content.test
 *
 * Pins that the repair feedback labels only FAILED tests with `Failed test`
 * (task 1699: passing lines with a file:line were reported as failures).
 */
import { describe, expect, it } from 'bun:test';
import { buildRepairFeedbackBlock, REPAIR_FEEDBACK_START } from './verify-repair-feedback-content';
import { saveCommittedRepairFeedback } from './verify-repair-feedback-save';

describe('buildRepairFeedbackBlock failure labelling', () => {
  it('does not label passing test lines as failed', () => {
    const verify = [
      '✓ services/foo.test.ts:12 — handles empty input',
      '(pass) services/bar.test.ts:30 > works',
      'ok 3 - services/baz.test.ts:44',
      ' 24 pass',
      ' 0 fail',
    ].join('\n');
    const block = buildRepairFeedbackBlock('検証失敗', 1, verify);
    expect(block).not.toContain('Failed test');
    expect(block).not.toContain('根本原因');
  });

  it('does not label a passing test whose name contains error or failed', () => {
    const verify = [
      '✓ services/p.test.ts:5 handles error responses',
      '(pass) services/q.test.ts:6 reports failed uploads',
    ].join('\n');
    expect(buildRepairFeedbackBlock('検証失敗', 1, verify)).not.toContain('Failed test');
  });

  it('labels failing lines in several runner formats', () => {
    const verify = [
      'FAIL services/a.test.ts:10 should X',
      '✗ services/b.test.ts:20 should Y',
      'not ok 2 - services/c.test.ts:30',
    ].join('\n');
    const block = buildRepairFeedbackBlock('検証失敗', 1, verify);
    expect(block).toContain('Failed test: services/a.test.ts:10');
    expect(block).toContain('Failed test: services/b.test.ts:20');
    expect(block).toContain('Failed test: services/c.test.ts:30');
  });

  it('labels only the failing line when pass and fail are mixed', () => {
    const verify = [
      '✓ services/ok.test.ts:1 fine',
      '✗ services/bad.test.ts:2 broken',
      '(pass) services/ok2.test.ts:3',
    ].join('\n');
    const block = buildRepairFeedbackBlock('検証失敗', 1, verify);
    expect(block).toContain('Failed test: services/bad.test.ts:2');
    expect(block).not.toContain('ok.test.ts');
    expect(block).not.toContain('ok2.test.ts');
  });

  it('labels a location whose error text is on the next line', () => {
    const verify = [
      'error: expect(received).toBe(expected)',
      '      at services/d.test.ts:55',
    ].join('\n');
    const block = buildRepairFeedbackBlock('検証失敗', 1, verify);
    expect(block).toContain('Failed test: services/d.test.ts:55');
  });

  it('does not label a summary line with zero failures', () => {
    const verify = 'Ran services/e.test.ts:7 — 0 fail, 5 pass';
    const block = buildRepairFeedbackBlock('検証失敗', 1, verify);
    expect(block).not.toContain('Failed test');
  });
});

/** A deliberate-RED excerpt under its own heading, as a runner would print it. */
const RED_SECTION = [
  '## 意図的RED',
  'error: expect(received).toHaveBeenCalledTimes(expected)',
  '      at services/red.test.ts:46',
  '## 現行の結果',
];

/** A real failure that must survive every exclusion. */
const real = (n: number) => `✗ services/real.test.ts:${n} broken`;

const build = (lines: string[]) => buildRepairFeedbackBlock('検証失敗', 1, lines.join('\n'));

describe('buildRepairFeedbackBlock intentional RED exclusion', () => {
  it('omits failure lines for empty content', () => {
    for (const content of [undefined, '']) {
      const block = buildRepairFeedbackBlock('検証失敗', 1, content);
      expect(block).not.toContain('Failed test');
      expect(block).not.toContain('根本原因');
    }
  });

  it('omits the root-cause line when every location is an intentional RED', () => {
    const block = build(RED_SECTION.slice(0, 3));
    expect(block).not.toContain('Failed test');
    expect(block).not.toContain('根本原因');
  });

  it('skips locations under an intentional RED heading', () => {
    const block = build([
      '### 呼び出し行を意図的に外したRED',
      '',
      'error: expected 1 / received 0',
      '  at C:\\Users\\x\\AppData\\Local\\Temp\\copy\\services\\red.test.ts:46',
    ]);
    expect(block).not.toContain('red.test.ts');
  });

  it('keeps failures after the next heading', () => {
    const block = build([...RED_SECTION, real(1)]);
    expect(block).toContain('Failed test: services/real.test.ts:1');
    expect(block).not.toContain('red.test.ts');
  });

  it('skips the fence introduced by an intentional RED lead-in', () => {
    const block = build([
      '意図的REDの記録:',
      '',
      '```text',
      '✗ services/red.test.ts:1',
      '',
      '✗ services/red.test.ts:2',
      '```',
      real(3),
    ]);
    expect(block).not.toContain('red.test.ts');
    expect(block).toContain('services/real.test.ts:3');
  });

  it('keeps failures after a plain mention of intentional RED', () => {
    const block = build([
      '意図的REDの services/red.test.ts:1 は error を確認済み',
      '```',
      real(2),
      '```',
    ]);
    expect(block).toContain('services/real.test.ts:2');
    expect(block).not.toContain('red.test.ts');
  });

  it('skips only the marked table row', () => {
    const block = build([
      '| 意図的RED | ❌ services/red.test.ts:1 |',
      '| 現行 | ❌ services/real.test.ts:2 |',
    ]);
    expect(block).not.toContain('red.test.ts');
    expect(block).toContain('services/real.test.ts:2');
  });

  it('skips children of a marked list item but keeps siblings', () => {
    const block = build([
      '- 意図的RED',
      '  - ✗ services/red.test.ts:1',
      '',
      '  ```',
      '✗ services/red.test.ts:2',
      '  ```',
      `- ${real(3)}`,
    ]);
    expect(block).not.toContain('red.test.ts');
    expect(block).toContain('services/real.test.ts:3');
  });

  it('keeps failures when the marker is negated', () => {
    const block = build([
      ...RED_SECTION,
      `意図的REDではない ${real(1)}`,
      `非意図的な失敗 ${real(2)}`,
      `対照RED未実施 ${real(3)}`,
    ]);
    for (const n of [1, 2, 3]) expect(block).toContain(`services/real.test.ts:${n}`);
    expect(block).not.toContain('red.test.ts');
  });

  it('keeps failures without an explicit marker', () => {
    const block = build([
      ...RED_SECTION,
      `対照 ${real(1)}`,
      '✗ C:/Users/x/AppData/Local/Temp/copy/env-rerun.test.ts:297',
    ]);
    expect(block).toContain('services/real.test.ts:1');
    expect(block).toContain('env-rerun.test.ts:297');
    expect(block).not.toContain('red.test.ts');
  });

  it('ignores markers inside fenced output', () => {
    const block = build([
      ...RED_SECTION,
      '```',
      '# 意図的RED',
      '✗ services/real.test.ts:1 > 意図的RED を除く',
      real(2),
      '```',
    ]);
    expect(block).toContain('services/real.test.ts:1');
    expect(block).toContain('services/real.test.ts:2');
    expect(block).not.toContain('red.test.ts');
  });

  it('ends the lead-in block before a heading or table row', () => {
    for (const [boundary, kept] of [
      ['## 現行の結果 ✗ services/real.test.ts:1', 'services/real.test.ts:1'],
      ['| 現行 | ❌ services/real.test.ts:2 |', 'services/real.test.ts:2'],
    ]) {
      const block = build(['意図的RED:', '✗ services/red.test.ts:1', boundary]);
      expect(block).toContain(kept);
      expect(block).not.toContain('red.test.ts');
    }
  });

  it('counts only real failures toward the limit', () => {
    const block = build([...RED_SECTION, real(1), real(2), real(3), real(4)]);
    expect(block).toContain('services/real.test.ts:3');
    expect(block).not.toContain('services/real.test.ts:4');
    expect(block).toContain('...他 1 件');
    expect(block).not.toContain('red.test.ts');
  });

  it('keeps a real failure that shares a location with an intentional RED', () => {
    const shared = '✗ services/red.test.ts:46 current';
    for (const lines of [
      [...RED_SECTION, shared],
      [shared, ...RED_SECTION],
    ]) {
      const block = build(lines);
      expect(block).toContain('Failed test: services/red.test.ts:46 — current');
      expect(block).not.toContain('toHaveBeenCalledTimes');
    }
  });

  it('does not re-quote locations from a previous feedback block', () => {
    const block = build([
      '<!-- repair-feedback:start -->',
      'Failed test: services/red.test.ts:46 — error',
      '<!-- repair-feedback:end -->',
      real(1),
    ]);
    expect(block).not.toContain('red.test.ts');
    expect(block).toContain('services/real.test.ts:1');
  });

  it('accepts spacing, case and full-width colon variants', () => {
    const block = build([
      '意図的 RED：',
      '✗ services/red.test.ts:1',
      '',
      '意図的な red ✗ services/red.test.ts:2',
      '',
      real(3),
    ]);
    expect(block).not.toContain('red.test.ts');
    expect(block).toContain('services/real.test.ts:3');
  });

  it('handles CRLF and Windows paths', () => {
    const lines = [...RED_SECTION, '✗ C:\\repo\\services\\real.test.ts:9 broken'];
    const crlf = buildRepairFeedbackBlock('検証失敗', 1, lines.join('\r\n'));
    expect(crlf).toBe(build(lines));
    expect(crlf).toContain('\\repo\\services\\real.test.ts:9');
    expect(crlf).not.toContain('red.test.ts');
  });

  it('tolerates an unterminated fence', () => {
    const block = build([...RED_SECTION, '```', real(1)]);
    expect(block).toContain('services/real.test.ts:1');
    expect(block).not.toContain('red.test.ts');
  });
});

describe('saveCommittedRepairFeedback', () => {
  it('saves feedback without intentional RED locations', async () => {
    let saved = '';
    const tx = {
      task: { findFirst: async () => null },
      workflowFileVersion: { create: async () => ({}) },
      workflowFile: {
        upsert: async (args: { update: { content: string } }) => {
          saved = args.update.content;
          return { id: 1 };
        },
      },
    } as unknown as Parameters<typeof saveCommittedRepairFeedback>[0];
    const verify = [...RED_SECTION, real(1)].join('\n');

    await saveCommittedRepairFeedback(tx, 1, '検証失敗', verify, 1, null);

    // The report body is preserved, so only the appended block is inspected.
    const block = saved.slice(saved.indexOf(REPAIR_FEEDBACK_START));
    expect(block).toContain('Failed test: services/real.test.ts:1');
    expect(block).not.toContain('red.test.ts');
  });
});
