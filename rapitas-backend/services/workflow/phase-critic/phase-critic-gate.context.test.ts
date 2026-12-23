/**
 * phase-critic-gate.context.test
 *
 * buildCriticExhaustedFeedback: reasons of a spent critic retry budget reach the next
 * instruction, with a separate heading, freshness, caps and fail-open behaviour.
 * gatherCriticContext: Task.constraints reach the lens input.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Row = { cause: string; metadata: string | null; createdAt: Date };
let rows: Row[] = [];
let failRead = false;
type TaskRow = {
  title: string;
  description: string | null;
  acceptanceCriteria: string | null;
  constraints?: string | null;
};
let taskRow: TaskRow | null = null;

mock.module('../../../config/database', () => ({
  prisma: {
    // Mirrors Prisma: only the selected columns come back.
    task: {
      findUnique: async (args: { select: Record<string, boolean> }) =>
        taskRow && Object.fromEntries(Object.entries(taskRow).filter(([k]) => args.select[k])),
    },
    workflowFile: {
      findFirst: async () => ({ content: 'research body' }),
      findUnique: async () => null,
    },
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

const { buildCriticFeedback, buildCriticExhaustedFeedback, gatherCriticContext } =
  await import('./phase-critic-gate.context');
const { buildCriticUserMessage } = await import('./phase-critic.input');

const at = (s: number) => new Date(1_700_000_000_000 + s * 1000);
const exhausted = (reasons: unknown, s = 10, cause = 'research_critic_exhausted'): Row => ({
  cause,
  metadata: JSON.stringify({ reasons }),
  createdAt: at(s),
});

beforeEach(() => {
  rows = [];
  failRead = false;
  taskRow = null;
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

describe('gatherCriticContext constraints', () => {
  const base: TaskRow = {
    title: 'タイトル',
    description: '説明文',
    acceptanceCriteria: JSON.stringify(['受入基準A']),
  };
  const gather = async (constraints: string | null, phase: 'research' | 'plan' = 'plan') => {
    taskRow = { ...base, constraints };
    const context = await gatherCriticContext(1, phase);
    return { context, ...buildCriticUserMessage('artifact', context) };
  };

  test('制約が空なら点検役の入力は変わらない', async () => {
    taskRow = base;
    const without = buildCriticUserMessage('artifact', await gatherCriticContext(1, 'plan'));
    for (const value of [null, '[]', '{oops', '{"a":"b"}', '["  ","\\n"]', '[1]']) {
      const { context, message } = await gather(value);
      expect(context?.unavailable).toBeUndefined();
      expect(context?.taskBrief).toBeDefined();
      expect(context?.constraints).toBeUndefined();
      expect(message).toBe(without.message);
    }
  });

  test('制約の本文が調査と計画の入力に含まれる', async () => {
    for (const phase of ['research', 'plan'] as const) {
      const { message } = await gather(JSON.stringify(['  一意な制約QWE456  ']), phase);
      expect(message).toContain('# 制約（参考資料 — 批評対象ではない）\n- 一意な制約QWE456');
      const iConstraints = message.indexOf('# 制約');
      expect(iConstraints).toBeGreaterThan(message.indexOf('# 受入基準'));
      if (phase === 'plan') {
        expect(iConstraints).toBeLessThan(message.indexOf('# 先行フェーズ文書'));
      }
    }
  });

  test('制約だけがあるタスクでも文脈を返す', async () => {
    taskRow = { title: '', description: null, acceptanceCriteria: null, constraints: '["C1"]' };
    expect((await gatherCriticContext(1, 'research'))?.constraints).toEqual(['C1']);
  });

  test('制約は上限ちょうどで切れず1字超えで要求の切断になる', async () => {
    // The cap counts the "- " prefix added to each entry.
    const exact = await gather(JSON.stringify(['c'.repeat(11_998)]));
    expect(exact.message).toContain('c'.repeat(11_998));
    expect(exact.truncated).toBe(false);
    expect(exact.requirementsOrArtifactTruncated).toBe(false);
    const over = await gather(JSON.stringify(['c'.repeat(11_999)]));
    expect(over.truncated).toBe(true);
    expect(over.requirementsOrArtifactTruncated).toBe(true);
  });
});
