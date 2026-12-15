/**
 * assistant-status.routes tests
 *
 * The three supervisor routes over a fixed StatusSource: each answers from
 * the source, records its own audit row under its declared capability, and
 * performs nothing.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { createAssistantStatusRoutes } from './assistant-status.routes';
import { source, task } from '../../services/assistant/status/status-source.fixture';
import type { RecordActionInput } from '../../services/assistant/action-log';
import type { StatusInquiryRecord } from '../../services/assistant/status/status-source';

let audited: RecordActionInput[] = [];
let inquiries: StatusInquiryRecord[] = [];

const QUESTION = [
  '```json:options',
  JSON.stringify({
    questions: [
      {
        id: 'Q1',
        summary: '方式',
        options: [{ key: 'A', label: '方式A' }],
        recommended: 'A',
        recommendedReason: '計画どおり',
      },
    ],
  }),
  '```',
].join('\n');

const app = createAssistantStatusRoutes({
  source: () =>
    source({
      tasks: [task(1600), task(1588, { workflowStatus: 'awaiting_question' })],
      questions: { 1588: QUESTION },
      runningAgents: {
        1600: {
          executionId: 7,
          role: 'workflow-implementer',
          startedAt: null,
          chunks: [{ text: '[Tool: Read] a.ts', at: new Date('2026-11-29T02:59:00Z') }],
        },
      },
      inquiries,
    }),
  record: async (input) => {
    audited.push(input);
    return audited.length;
  },
});

async function post(path: string, body: unknown) {
  const res = await app.handle(
    new Request(`http://localhost/assistant/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

beforeEach(() => {
  audited = [];
  inquiries = [];
});

describe('POST /assistant/status', () => {
  test('answers the question the sentence asks and records task.status', async () => {
    const { status, json } = await post('status', { text: '1600 はなぜ止まっている？' });
    expect(status).toBe(200);
    expect(json).toMatchObject({ success: true, focus: 'task', taskId: 1600 });
    expect(audited[0]).toMatchObject({ capabilityId: 'task.status', status: 'executed' });
  });

  test('a numbered question returns the agent section and records the sentence', async () => {
    const { json } = await post('status', { text: '1600 は何してる？' });
    const sections = json.sections as Array<{ key: string; lines: string[] }>;
    const lines = sections.find((s) => s.key === 'agent')?.lines;
    expect(lines).toContain('直近の操作: [Tool: Read] a.ts');
    expect(inquiries).toHaveLength(1);
    expect(inquiries[0]).toMatchObject({ question: '1600 は何してる？', outcome: 'answered' });
  });

  test('a question without a task number records no conversation', async () => {
    await post('status', { text: 'いま何が動いている？' });
    expect(inquiries).toHaveLength(0);
  });

  test('a sentence without a status rule is answered as what is running', async () => {
    const { json } = await post('status', { text: 'こんにちは' });
    expect(json.focus).toBe('running');
  });

  test('rejects an empty sentence', async () => {
    const res = await app.handle(
      new Request('http://localhost/assistant/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '' }),
      }),
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});

describe('POST /assistant/reply-draft', () => {
  test('proposes the selection and records it as a proposal', async () => {
    const { json } = await post('reply-draft', { text: '1588 の質問に A で答えて' });
    expect(json.draft).toMatchObject({ status: 'ready', taskId: 1588 });
    expect(audited[0]).toMatchObject({ capabilityId: 'question.reply-draft', status: 'proposed' });
  });
});

describe('POST /assistant/operate-draft', () => {
  test('proposes the stop with what is lost', async () => {
    const { json } = await post('operate-draft', { text: '1600 を止めて' });
    expect(json.draft).toMatchObject({ kind: 'stop', taskId: 1600 });
    expect(audited[0]).toMatchObject({ capabilityId: 'task.operate-draft', status: 'proposed' });
  });
});

// Plan R4: "回答待ちの質問は？" through the route reaches the 21st question.
// The stand-in keeps the real cap unless the answer asks for all.
describe('POST /assistant/status with 21 waiting questions', () => {
  test('the 21st task and its question summary are in the answer', async () => {
    const tasks = Array.from({ length: 21 }, (_, i) =>
      task(4000 + i, { workflowStatus: 'awaiting_question' }),
    );
    const questions = Object.fromEntries(
      tasks.map((t, i) => [t.id, QUESTION.replace('"方式"', `"論点${i}"`)]),
    );
    const base = source({ tasks, questions });
    const many = createAssistantStatusRoutes({
      source: () => ({
        ...base,
        listTasksByWorkflowStatus: async (ws, opts) => {
          const all = await base.listTasksByWorkflowStatus(ws);
          return opts?.all ? all : all.slice(0, 21);
        },
      }),
      record: async () => 1,
    });
    const res = await many.handle(
      new Request('http://localhost/assistant/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '回答待ちの質問は？' }),
      }),
    );
    const json = (await res.json()) as {
      focus: string;
      sections: Array<{ key: string; lines: string[] }>;
    };
    expect(json.focus).toBe('questions');
    const lines = json.sections.find((s) => s.key === 'questions')?.lines.join('\n') ?? '';
    expect(lines).toContain('#4020 ');
    expect(lines).toContain('Q1: 論点20 /');
    expect(lines).toContain('#4000 ');
  });
});
