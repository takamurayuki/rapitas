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

/** A question.md with one question whose summary is `summary`. */
const QUESTION_BLOCK = (summary: string) =>
  [
    '```json:options',
    JSON.stringify({
      questions: [
        {
          id: 'Q1',
          summary,
          options: [{ key: 'A', label: 'A案' }],
          recommended: 'A',
          recommendedReason: 'r',
        },
      ],
    }),
    '```',
  ].join('\n');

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
  // Plan R4: "回答待ちの質問は？" lists every waiting task. The stand-in source
  // keeps the real contract — capped at MAX_WAITING_TASKS + 1 unless asked
  // for all — so a fix that only drops the display cut still fails at 22.
  function waitingSource(n: number) {
    const tasks = Array.from({ length: n }, (_, i) =>
      task(2000 + i, { workflowStatus: 'awaiting_question', title: `質問タスク${i}` }),
    );
    const questions = Object.fromEntries(tasks.map((t, i) => [t.id, QUESTION_BLOCK(`要点${i}`)]));
    const base = source({ tasks, questions });
    const calls: Array<{ all?: boolean } | undefined> = [];
    const read: number[] = [];
    return {
      calls,
      read,
      src: {
        ...base,
        listTasksByWorkflowStatus: async (ws: string, opts?: { all?: boolean }) => {
          calls.push(opts);
          const all = await base.listTasksByWorkflowStatus(ws);
          return opts?.all ? all : all.slice(0, MAX_WAITING_TASKS + 1);
        },
        readQuestion: async (id: number) => {
          read.push(id);
          return base.readQuestion(id);
        },
      },
    };
  }

  for (const n of [MAX_WAITING_TASKS, MAX_WAITING_TASKS + 1, MAX_WAITING_TASKS + 2]) {
    test(`${n} waiting questions are all listed, each once, with no cut note`, async () => {
      const w = waitingSource(n);
      const a = await answerStatus(w.src, { focus: 'questions', taskId: null });
      const q = a.sections.find((s) => s.key === 'questions');
      const body = q?.lines.join('\n') ?? '';
      for (let i = 0; i < n; i++) {
        expect(body.split(`#${2000 + i} `).length - 1).toBe(1);
        // The summary as the question line shows it, so 要点1 does not match 要点10.
        expect(body.split(`Q1: 要点${i} /`).length - 1).toBe(1);
      }
      expect(q?.notes).toBeUndefined();
      expect(w.calls).toEqual([{ all: true }]);
      expect(w.read).toHaveLength(n);
    });
  }

  test('a failed list read is a failure, not "no questions"', async () => {
    const base = source();
    const a = await answerStatus(
      {
        ...base,
        listTasksByWorkflowStatus: async () => {
          throw new Error('db down');
        },
      },
      { focus: 'questions', taskId: null },
    );
    const q = a.sections.find((s) => s.key === 'questions');
    expect(q?.failed).toBe(true);
    expect(q?.lines.join('\n')).not.toContain('回答待ちの質問はありません');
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
