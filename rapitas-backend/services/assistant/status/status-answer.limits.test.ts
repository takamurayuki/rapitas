/**
 * status-answer limits tests (task 1604, verify R2-R4)
 *
 * What the answer must not hide: a hold recorded more than a day ago that is
 * still live, a read that failed while the slots were listed, and a list that
 * was cut at its ceiling. Fixed StatusSource data only.
 */
import { describe, expect, test } from 'bun:test';
import { answerStatus } from './status-answer';
import { ago, source, task, text } from './status-source.fixture';
import { MAX_TRANSITIONS, MAX_WAITING_TASKS, type StatusTransition } from './status-source';

const held = (minutesAgo: number): StatusTransition => ({
  taskId: 1601,
  cause: 'parallel_recheck_held',
  fromStatus: 'plan_approved',
  toStatus: 'plan_approved',
  metadata: JSON.stringify({ opponentTaskId: 1600, files: ['old.ts'] }),
  createdAt: ago(minutesAgo),
});

describe('a hold recorded long ago', () => {
  test('is still named after 25 hours when nothing moved the task', async () => {
    const a = await answerStatus(
      source({
        tasks: [task(1601, { workflowStatus: 'plan_approved' })],
        transitions: [held(25 * 60)],
      }),
      { focus: 'task', taskId: 1601 },
    );
    const hold = a.sections.find((s) => s.key === 'hold')?.lines.join('\n') ?? '';
    expect(hold).toContain('#1600 と重なり');
    expect(hold).toContain('old.ts');
  });

  test('is resolved once a later transition moved the task', async () => {
    const moved: StatusTransition = {
      ...held(10),
      cause: 'phase_completed:planner',
      toStatus: 'in_progress',
    };
    const a = await answerStatus(
      source({ tasks: [task(1601)], transitions: [held(25 * 60), moved] }),
      { focus: 'task', taskId: 1601 },
    );
    expect(text(a)).not.toContain('#1600 と重なり');
  });
});

describe('a read that fails while listing the slots', () => {
  test('is noted on the slots section instead of reading as no hold', async () => {
    const base = source({ tasks: [task(1600), task(1601)] });
    const a = await answerStatus(
      {
        ...base,
        listTransitions: async () => {
          throw new Error('db down');
        },
        openPrerequisites: async () => {
          throw new Error('db down');
        },
      },
      { focus: 'running', taskId: null },
    );
    const slots = a.sections.find((s) => s.key === 'slots');
    expect(slots?.lines.join('\n')).toContain('#1600');
    const notes = (slots?.notes ?? []).join('\n');
    expect(notes).toContain('#1600');
    expect(notes).toContain('取得に失敗しました');
  });
});

describe('a list cut at its ceiling', () => {
  test(`more than ${MAX_WAITING_TASKS} waiting questions are cut with a note`, async () => {
    const tasks = Array.from({ length: MAX_WAITING_TASKS + 1 }, (_, i) =>
      task(2000 + i, { workflowStatus: 'awaiting_question' }),
    );
    const a = await answerStatus(source({ tasks }), { focus: 'questions', taskId: null });
    const q = a.sections.find((s) => s.key === 'questions');
    expect(q?.lines.join('\n')).toContain(`#${2000 + MAX_WAITING_TASKS - 1}`);
    expect(q?.lines.join('\n')).not.toContain(`#${2000 + MAX_WAITING_TASKS} `);
    expect((q?.notes ?? []).join('\n')).toContain('先頭');
  });

  test('exactly the ceiling of waiting questions carries no note', async () => {
    const tasks = Array.from({ length: MAX_WAITING_TASKS }, (_, i) =>
      task(2000 + i, { workflowStatus: 'awaiting_question' }),
    );
    const a = await answerStatus(source({ tasks }), { focus: 'questions', taskId: null });
    expect(a.sections.find((s) => s.key === 'questions')?.notes).toBeUndefined();
  });

  test('a transition read that hit its ceiling says the count is incomplete', async () => {
    const transitions = Array.from({ length: MAX_TRANSITIONS + 1 }, () => ({
      taskId: 1,
      cause: 'phase_completed:implementer',
      fromStatus: 'a',
      toStatus: 'b',
      metadata: null,
      createdAt: ago(5),
    }));
    const a = await answerStatus(source({ transitions }), { focus: 'bounces', taskId: null });
    const rate = a.sections.find((s) => s.key === 'bounceRate');
    expect((rate?.notes ?? []).join('\n')).toContain('不完全');
  });
});
