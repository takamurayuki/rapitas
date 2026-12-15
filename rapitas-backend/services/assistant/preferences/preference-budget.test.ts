/**
 * preference-budget.test
 *
 * The preference section stays inside its own share and inside the ceiling of
 * the whole companion context. Pure formatting: nothing is read.
 */
import { describe, expect, mock, test } from 'bun:test';

mock.module('../../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: {},
}));

const { formatCompanionContext, MAX_COMPANION_CONTEXT_CHARS } =
  await import('../companion-context');

const HEADING = 'この人が確かめた好み';

const section = (context: string) =>
  context.split('\n\n').find((part) => part.startsWith(HEADING)) ?? '';
const format = (patch: Partial<Parameters<typeof formatCompanionContext>[0]>) =>
  formatCompanionContext({ profile: null, character: null, goals: [], ...patch });
const goals = Array.from({ length: 6 }, (_, i) => ({
  name: `目標${i}${'あ'.repeat(90)}`,
  themes: [],
  milestones: [{ name: 'い'.repeat(90), paused: false, dueDate: null, criteria: [] }],
}));

describe('preference budget', () => {
  test('the 2000-character ceiling holds and the introduction shrinks', () => {
    const input = { profile: 'ぷ'.repeat(1200), character: 'き'.repeat(1200), goals };
    const without = format(input);
    const withPreference = format({ ...input, preferences: ['う'.repeat(90)] });
    expect(withPreference.length).toBeLessThanOrEqual(MAX_COMPANION_CONTEXT_CHARS);
    expect(withPreference).toContain(HEADING);
    const count = (text: string) => text.split('ぷ').length + text.split('き').length;
    expect(count(withPreference)).toBeLessThan(count(without));
  });

  test('one line is cut at 100 characters and newlines are flattened', () => {
    const lines = section(format({ preferences: [`見出し:\n${'う'.repeat(300)}`] })).split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toHaveLength(100);
    expect(lines[1].startsWith('- 見出し: ')).toBe(true);
  });

  test('no preferences, blank ones, or no room: no heading', () => {
    expect(format({ preferences: [] })).toBe('');
    expect(format({ preferences: ['  '] })).toBe('');
    const full = Array.from({ length: 40 }, () => goals[0]);
    const context = format({ goals: full, preferences: ['う'.repeat(90)] });
    expect(context).not.toContain(HEADING);
    expect(context.length).toBeLessThanOrEqual(MAX_COMPANION_CONTEXT_CHARS);
  });
});
