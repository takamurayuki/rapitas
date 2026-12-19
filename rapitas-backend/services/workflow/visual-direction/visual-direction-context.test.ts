/**
 * visual-direction-context.test
 *
 * The chosen direction reaches the implementer and verifier of the task that
 * asked, with both files in full (task 2061).
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { installMocks, resetState, state, style } from './visual-direction.test-helpers';

installMocks();
mock.module('../workflow-memory-context', () => ({ buildMemoryContext: async () => '' }));
mock.module('../workflow-goal-anchor', () => ({ buildGoalAnchor: async () => '' }));

const { buildVisualDirectionSection, buildVisualMd, buildVisualCss } =
  await import('./visual-direction-document');
const { readVisualStyle } = await import('./visual-direction-style');
const { buildImplementerContext } = await import('../workflow-implementer-context');
const { buildVerifierContext } = await import('../workflow-verifier-context');

const read = readVisualStyle(style(1), 1);
const choice = {
  round: 1,
  mockId: 'mock-1',
  system: 'Primer',
  summary: '特徴1',
  style: read.ok ? read.style : (undefined as never),
  comments: [],
};
const record = (metadata: unknown) =>
  state.transitions.push({
    id: 1,
    taskId: 10,
    fromStatus: 'awaiting_question',
    toStatus: 'draft',
    actor: 'user',
    cause: 'visual_direction_chosen',
    metadata: JSON.stringify(metadata),
  });
const texts = {
  researchHeader: 'R',
  planHeader: 'P',
  reviewHeader: 'Q',
  leadWithPlan: 'L',
  leadNoPlan: 'L',
  constraints: 'C',
  instruction: 'I',
  diffHeader: 'D',
};
const task = { title: '[UI] 一覧', description: null };
const implementer = () =>
  buildImplementerContext(10, task, 'ja', 'standard', 'info', texts, 'qf', 'style');
const verifier = () =>
  buildVerifierContext(10, 'verifier', task, 'ja', 'standard', 'info', texts, 'style');

beforeEach(resetState);

describe('visual direction section', () => {
  it('is empty when nothing was chosen', async () => {
    expect(await buildVisualDirectionSection(10, 'implementer', 'ja')).toBe('');
  });

  it('hands both files in full to the implementer and the verifier', async () => {
    record(choice);
    for (const ctx of [await implementer(), await verifier()]) {
      expect(ctx).toContain('見た目の決まり');
      expect(ctx).toContain(buildVisualMd(choice));
      expect(ctx).toContain(buildVisualCss(choice));
      expect(ctx).toContain('docs/design/visual.md');
    }
  }, 30_000);

  it('stops the role when the recorded choice cannot be read', async () => {
    record({ mockId: 'mock-1' });
    await expect(buildVisualDirectionSection(10, 'implementer', 'ja')).rejects.toThrow();
  });
});
