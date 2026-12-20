/**
 * node-suite-summary.test
 *
 * Pins when the console summary of a whole-suite script (`npm run test`) counts
 * as a passed count. Task 2127 was held because that one command had no count.
 */
import { describe, expect, test } from 'bun:test';
import { parseNodeSuiteSummary } from './node-suite-summary';
import { runMeasuredTests } from './verification-test-measurement';

const block = (tests: number, pass: number, fail = 0, cancelled = 0, skipped = 0) =>
  [
    `ℹ tests ${tests}`,
    'ℹ suites 0',
    `ℹ pass ${pass}`,
    `ℹ fail ${fail}`,
    `ℹ cancelled ${cancelled}`,
    `ℹ skipped ${skipped}`,
    'ℹ todo 0',
    'ℹ duration_ms 24505.8196',
    '',
  ].join('\n');
const HEAD = '\n> app@1.0.0 test\n> node --test crypto/*.test.mjs\n\n✔ opens the box (12.5ms)\n';

describe('parseNodeSuiteSummary', () => {
  test.each([
    ['the spec summary', HEAD + block(28, 28), 28],
    ['CRLF and colours', `\u001b[32m${HEAD}\u001b[39m${block(3, 3)}`.replace(/\n/g, '\r\n'), 3],
    ['the TAP summary', `TAP version 13\n${block(4, 4).replace(/ℹ/g, '#')}`, 4],
    ['skipped tests are not passes', HEAD + block(5, 3, 0, 0, 2), 3],
    [
      'a file without tests is not a test',
      `✔ crypto\\empty.test.mjs (50ms)\n${HEAD}${block(2, 2)}`,
      1,
    ],
  ])('reads %s', (_label, stdout, passed) => {
    expect(parseNodeSuiteSummary(stdout)).toBe(passed);
  });

  test.each([
    ['no summary', HEAD],
    ['empty output', ''],
    ['two summaries (chained runs)', HEAD + block(2, 2) + HEAD + block(3, 3)],
    ['output after the summary', `${HEAD}${block(2, 2)}lint: 3 problems\n`],
    ['a failure', HEAD + block(3, 2, 1)],
    ['a cancelled test', HEAD + block(3, 2, 0, 1)],
    ['counts that do not add up', HEAD + block(9, 2)],
    ['nothing executed', HEAD + block(2, 0, 0, 0, 2)],
    ['a cut summary', (HEAD + block(2, 2)).replace(/ℹ todo[\s\S]*/, '')],
    ['another runner', 'Tests: 3 passed, 3 total\n'],
  ])('does not read %s', (_label, stdout) => {
    expect(parseNodeSuiteSummary(stdout)).toBeUndefined();
  });
});

describe('runMeasuredTests with a whole-suite script', () => {
  const suite = (code: number, stdout: string) => async () => ({ code, stdout, stderr: '' });

  test('the script contributes its count to the total', async () => {
    const r = await runMeasuredTests(['npm run test'], '.', 1000, suite(0, HEAD + block(28, 28)));
    expect([r.passedCount, r.failedCount, r.exitCode]).toEqual([28, 0, 0]);
  });

  test.each([1, 124])('exit code %i is never counted', async (code) => {
    const r = await runMeasuredTests(
      ['npm run test'],
      '.',
      1000,
      suite(code, HEAD + block(28, 28)),
    );
    expect(r.passedCount).toBeUndefined();
  });
});
