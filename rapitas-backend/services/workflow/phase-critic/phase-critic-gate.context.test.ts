/**
 * phase-critic-gate.context.test
 *
 * buildCriticExhaustedFeedback: reasons of a spent critic retry budget reach the next
 * instruction, with a separate heading, freshness, caps and fail-open behaviour.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Row = { cause: string; metadata: string | null; createdAt: Date };
let rows: Row[] = [];
let failRead = false;

mock.module('../../../config/database', () => ({
  prisma: {
    workflowTransition: {
      findFirst: async (args: { where: { cause: string; createdAt?: { gt: Date } } }) => {
        if (failRead) throw new Error('db down');
        const gt = args.where.createdAt?.gt;
        const hits = rows
          .filter((r) => r.cause === args.where.cause && (!gt || r.createdAt > gt))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        return hits[0] ? { ...hits[0], id: 1 } : null;
      },
    },
  },
}));

const { buildCriticFeedback, buildCriticExhaustedFeedback } =
  await import('./phase-critic-gate.context');

const at = (s: number) => new Date(1_700_000_000_000 + s * 1000);
const exhausted = (reasons: unknown, s = 10, cause = 'research_critic_exhausted'): Row => ({
  cause,
  metadata: JSON.stringify({ reasons }),
  createdAt: at(s),
});

beforeEach(() => {
  rows = [];
  failRead = false;
});

describe('buildCriticExhaustedFeedback', () => {
  test('old buildCriticFeedback drops exhausted-only history, new function returns reasons', async () => {
    rows = [exhausted(['原因の形が未調査'])];
    expect(await buildCriticFeedback(1, 'research')).toBe('');
    const out = await buildCriticExhaustedFeedback(1, 'research');
    expect(out).toContain('調査段階の未解決指摘');
    expect(out).toContain('- 原因の形が未調査');
  });

  test('returns empty when no exhausted transition', async () => {
    expect(await buildCriticExhaustedFeedback(1, 'research')).toBe('');
  });

  test('returns empty on empty or malformed reasons', async () => {
    rows = [exhausted([])];
    expect(await buildCriticExhaustedFeedback(1, 'research')).toBe('');
    rows = [{ cause: 'research_critic_exhausted', metadata: '{oops', createdAt: at(1) }];
    expect(await buildCriticExhaustedFeedback(1, 'research')).toBe('');
    rows = [{ cause: 'research_critic_exhausted', metadata: null, createdAt: at(1) }];
    expect(await buildCriticExhaustedFeedback(1, 'research')).toBe('');
  });

  test('caps reasons at 12', async () => {
    rows = [exhausted(Array.from({ length: 13 }, (_, i) => `r${i}`))];
    const out = await buildCriticExhaustedFeedback(1, 'research');
    expect(out).toContain('- r11');
    expect(out).not.toContain('- r12');
    rows = [exhausted(Array.from({ length: 12 }, (_, i) => `r${i}`))];
    expect(await buildCriticExhaustedFeedback(1, 'research')).toContain('- r11');
  });

  test('truncates each reason to 400 chars', async () => {
    rows = [exhausted(['a'.repeat(400)])];
    expect(await buildCriticExhaustedFeedback(1, 'research')).toContain(`- ${'a'.repeat(400)}`);
    rows = [exhausted(['b'.repeat(401)])];
    const out = await buildCriticExhaustedFeedback(1, 'research');
    expect(out).toContain(`- ${'b'.repeat(400)}`);
    expect(out).not.toContain('b'.repeat(401));
  });

  test('skips stale exhausted after re-research', async () => {
    rows = [
      exhausted(['古い指摘'], 10),
      { cause: 'phase_completed:researcher', metadata: null, createdAt: at(20) },
    ];
    expect(await buildCriticExhaustedFeedback(1, 'research')).toBe('');
  });

  test('keeps exhausted when the only completion is older', async () => {
    rows = [
      { cause: 'phase_completed:researcher', metadata: null, createdAt: at(5) },
      exhausted(['新しい指摘'], 10),
    ];
    expect(await buildCriticExhaustedFeedback(1, 'research')).toContain('新しい指摘');
  });

  test('returns empty when DB read fails', async () => {
    failRead = true;
    expect(await buildCriticExhaustedFeedback(1, 'research')).toBe('');
  });

  test('uses an English heading for en', async () => {
    rows = [exhausted(['x'])];
    expect(await buildCriticExhaustedFeedback(1, 'research', 'en')).toContain(
      'Unresolved research-stage',
    );
  });
});
