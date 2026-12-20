/**
 * screen-mock-reread.test
 *
 * A refused mock is written again once with the reason, and never accepted unchecked.
 */
import { describe, it, expect, mock } from 'bun:test';
import { readMockOrAskAgain } from './screen-mock-reread';

const answerOf = (html: string) =>
  '```json screen-mock\n' + JSON.stringify({ summary: '案', html }) + '\n```';
const GOOD = answerOf('<!doctype html><html><body><p>案</p></body></html>');
// The shape that stopped task 2117: a "<" that starts no tag.
const UNREADABLE = answerOf('<!doctype html><html><body><p>1 < 2</p></body></html>');
const SCRIPT = answerOf('<!doctype html><html><body><script>x</script></body></html>');

describe('readMockOrAskAgain', () => {
  it('a readable answer is not asked for again', async () => {
    const generate = mock(async () => GOOD);
    expect((await readMockOrAskAgain('P', GOOD, generate)).ok).toBe(true);
    expect(generate).not.toHaveBeenCalled();
  });

  it('a refused answer is asked for once more, with the prompt, the reason and the answer', async () => {
    const sent: string[] = [];
    const read = await readMockOrAskAgain('元の指示', UNREADABLE, async (p) => {
      sent.push(p);
      return GOOD;
    });
    expect(read.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].startsWith('元の指示')).toBe(true);
    expect(sent[0]).toContain('html: unreadable_tag');
    expect(sent[0]).toContain(UNREADABLE);
  });

  it.each([
    ['refused again', async () => SCRIPT],
    ['an empty answer', async () => null],
    [
      'a failed call',
      async () => {
        throw new Error('boom');
      },
    ],
  ])('%s keeps the first refusal and asks no third time', async (_name, reply) => {
    const generate = mock(reply as () => Promise<string | null>);
    expect(await readMockOrAskAgain('P', UNREADABLE, generate)).toEqual({
      ok: false,
      reason: 'html: unreadable_tag',
    });
    expect(generate).toHaveBeenCalledTimes(1);
  });
});
