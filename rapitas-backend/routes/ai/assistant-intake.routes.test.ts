/**
 * assistant-intake.routes.test
 *
 * ラピ's first non-display capability. The property that matters is not what
 * it returns but what it cannot do: propose a task without writing anything.
 *
 * So the database is a recording stand-in and the test asserts on the calls
 * that were made, not merely that the response looked right — a route that
 * quietly created the task would still return a perfectly good draft.
 */
import { describe, expect, test, beforeEach, mock } from 'bun:test';
import { aiClientStub } from '../../tests/helpers/ai-client-stub';

/** Every `prisma.<model>.<method>` touched during a request. */
let calls: string[] = [];

/** The audit rows the route wrote. */
let audited: Record<string, unknown>[] = [];

const THEMES = [
  { id: 1, name: 'rapitas' },
  { id: 36, name: '健康' },
];

/**
 * A prisma stand-in that records the path of anything reached for.
 * Reads resolve; nothing is special-cased, so an unexpected write shows up as
 * a recorded call rather than as a crash the route could swallow.
 */
const recordingPrisma = new Proxy(
  {},
  {
    get: (_target, model: string) =>
      new Proxy(
        {},
        {
          get: (_t, method: string) => {
            return async (args?: { data?: Record<string, unknown> }) => {
              calls.push(`${model}.${String(method)}`);
              if (model === 'assistantAction' && method === 'create') {
                audited.push(args?.data ?? {});
                return { id: audited.length };
              }
              return model === 'theme' && method === 'findMany' ? THEMES : null;
            };
          },
        },
      ),
  },
);

/** What the stand-in model answers, or the error it throws. */
let modelReply: string | Error = JSON.stringify({
  title: 'アバターの吹き出しが長文で崩れる問題を修正',
  summary: '長文で折り返されず崩れる',
  themeId: 1,
  themeReason: 'アバターは rapitas 本体の機能のため',
  priority: 'high',
  dueDate: null,
  estimatedHours: 2,
  acceptanceCriteria: ['長文でも吹き出しの幅を超えない'],
  unclear: [],
});

// NOTE: The full stub, not just sendAIMessage — mock.module replaces the whole module
// process-wide, and a one-export stub broke every other importer (#1286).
mock.module('../../utils/ai-client', () =>
  aiClientStub({
    sendAIMessage: async (options: { messages?: { content: string }[] }) => {
      modelInputs.push((options?.messages ?? []).map((m) => m.content).join(' '));
      if (modelReply instanceof Error) throw modelReply;
      return { content: modelReply, tokensUsed: 0 };
    },
  }),
);

mock.module('../../config/database', () => ({
  prisma: recordingPrisma,
  ensureDatabaseConnection: async () => {},
}));

/** What the evidence stand-in returns (task 1606), or the error it throws. */
let evidenceResult: Record<string, unknown> | Error = {
  status: 'ok',
  units: [],
  needsHuman: false,
  text: 'K-12（2026-11-20、関連度 0.72） 吹き出しの幅',
  belowFloor: 0,
  droppedByLimit: 0,
  droppedByChars: 0,
};
const evidenceTargets: Record<string, unknown>[] = [];
const EVIDENCE_VIEW = {
  status: 'ok',
  needsHuman: false,
  items: [
    { ref: 'K-12', title: 't', date: '2026-11-20', relevance: 0.72, stale: false, note: null },
  ],
};
const modelInputs: string[] = [];
mock.module('../../services/assistant/evidence', () => ({
  gatherDecisionEvidence: async (target: Record<string, unknown>) => {
    evidenceTargets.push(target);
    if (evidenceResult instanceof Error) throw evidenceResult;
    return evidenceResult;
  },
  answerQuestionWithEvidence: async () => ({}),
  toEvidenceView: (b: { needsHuman?: boolean }) => ({
    ...EVIDENCE_VIEW,
    needsHuman: b.needsHuman === true,
  }),
  wrapEvidenceForPrompt: (t: string) => `<evidence> ${t} </evidence>`,
  EVIDENCE_NONE_TEXT: '根拠なし',
  EVIDENCE_UNAVAILABLE_TEXT: '根拠の取得に失敗（根拠なしではない）',
  EVIDENCE_MAX_CHARS: { question: 6000, task_draft: 2000, status: 6000, coordination: 6000 },
  KNOWLEDGE_RECALL_LIMIT: 15,
  RELEVANCE_FLOOR: 0.2,
  RELEVANCE_WEIGHTS: { vector: 0.6, lexical: 0.3, facet: 0.1 },
  EVIDENCE_LIMITS: { knowledge: 5, decision: 5, task: 3, episode: 2 },
}));

const { assistantIntakeRoutes } = await import('./assistant-intake.routes');

/** POST a body to the route under test and return the parsed response. */
async function postDraft(body: unknown) {
  const res = await assistantIntakeRoutes.handle(
    new Request('http://localhost/assistant/task-draft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: res.status === 200 ? await res.json() : null };
}

/** The one write proposing is allowed to make: its own audit record. */
const AUDIT_WRITE = 'assistantAction.create';

/** The prisma methods that change data. */
const WRITE_METHODS = [
  'create',
  'createMany',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
  'executeRaw',
  '$executeRaw',
  '$executeRawUnsafe',
];

beforeEach(() => {
  calls = [];
  audited = [];
  modelReply = DEFAULT_MODEL_REPLY;
});

/** The good answer, restored before each test. */
const DEFAULT_MODEL_REPLY = modelReply;

describe('POST /assistant/task-draft', () => {
  test('proposes a task', async () => {
    const { status, json } = await postDraft({ text: 'rapitas のアバターを直す 2時間' });
    expect(status).toBe(200);
    expect(json.draft.title.length).toBeGreaterThan(0);
    expect(json.draft.themeId).toBe(1);
    expect(json.draft.estimatedHours).toBe(2);
  });

  test('returns no id, because it created nothing', async () => {
    const { json } = await postDraft({ text: 'rapitas のアバターを直す' });
    expect(json.draft.id).toBeUndefined();
  });

  // The one that matters. Proposing writes exactly one row — its own audit
  // record — and nothing else. Recording that ラピ suggested something is not
  // a change to the user's data; a write to any other model would be, so the
  // exemption is spelled out rather than the assertion relaxed.
  test('changes nothing of the user own, whatever it understood', async () => {
    await postDraft({ text: 'rapitas のアバターを直す 2時間 緊急 明日まで' });
    const writes = calls.filter((c) => WRITE_METHODS.some((m) => c.endsWith(`.${m}`)));
    expect(writes).toEqual([AUDIT_WRITE]);
  });

  // NOTE: task 1604 added one read — the open tasks, for the supervisor-grade
  // draft's similar-task search. Still reads only, and still one write.
  // NOTE: task 1801 added the companion context — the profile, the way of
  // working and the current goals. Three more reads, no more writes.
  // NOTE: task 1802 added the confirmed preferences to that context
  // (readConfirmedPreferences, a knowledgeEntry read). One more read, no more writes.
  test('reads the themes and the open tasks, and writes only its own record', async () => {
    await postDraft({ text: 'rapitas のアバターを直す' });
    expect(calls).toEqual([
      'theme.findMany',
      'userSettings.findFirst',
      'userSettings.findFirst',
      'project.findMany',
      'knowledgeEntry.findMany',
      'task.findMany',
      AUDIT_WRITE,
    ]);
  });

  test('returns the supervisor-grade sections with the two fixed criteria', async () => {
    const { json } = await postDraft({ text: 'rapitas のアバターを直すタスクを起票して' });
    const supervisor = json.draft.supervisor;
    expect(supervisor.purpose).toBe('「rapitas のアバターを直すタスクを起票して」');
    expect(supervisor.fixedCriteria).toHaveLength(2);
    expect(supervisor.fixedCriteria[1]).toContain('300行');
    for (const h of ['## 目的', '## 背景', '## やること', '## 範囲外', '## 注意']) {
      expect(supervisor.description).toContain(h);
    }
  });

  test('records the proposal, so a draft the user walked away from still shows', async () => {
    await postDraft({ text: 'rapitas のアバターを直す' });
    expect(audited[0]).toMatchObject({ capabilityId: 'task.draft', status: 'proposed' });
  });

  // The point of reading intent: the theme is chosen from meaning, and the
  // reason is the model's own words rather than "the name was in the text".
  test('reports that it read the intent, and why it chose the theme', async () => {
    const { json } = await postDraft({ text: 'アバターの吹き出しが長文だと崩れる' });
    expect(json.source).toBe('intent');
    expect(json.draft.themeId).toBe(1);
    expect(json.draft.themeReason).toBe('アバターは rapitas 本体の機能のため');
    // The model's criterion first; ラピ supplements to the design's minimum of 3 (段B).
    expect(json.draft.acceptanceCriteria[0]).toBe('長文でも吹き出しの幅を超えない');
    expect(json.draft.acceptanceCriteria).toHaveLength(3);
  });

  // RAPITAS_AUX_AI=off, no provider, CLI busy. The feature degrades to the
  // pattern reader instead of failing, and says so.
  test('falls back to patterns when the model is unavailable, and says so', async () => {
    modelReply = new Error('補助AI機能は無効化されています (RAPITAS_AUX_AI=off)。');
    const { status, json } = await postDraft({ text: 'rapitas のアバターを直す 2時間' });
    expect(status).toBe(200);
    expect(json.source).toBe('patterns');
    expect(json.draft.title.length).toBeGreaterThan(0);
  });

  test('rejects an empty body', async () => {
    const { status } = await postDraft({ text: '' });
    expect(status).not.toBe(200);
  });

  // A pasted document should not become a parse attempt of the whole thing.
  test('rejects text beyond the length cap', async () => {
    const { status } = await postDraft({ text: 'あ'.repeat(2001) });
    expect(status).not.toBe(200);
  });
});

describe('POST /assistant/task-draft — past knowledge (task 1606)', () => {
  test('下書きの前に根拠を集め、モデルの入力と応答の evidence に付ける', async () => {
    evidenceTargets.length = 0;
    modelInputs.length = 0;
    const { json } = await postDraft({ text: 'rapitas のアバターを直す' });
    expect(evidenceTargets[0]).toMatchObject({
      kind: 'task_draft',
      text: 'rapitas のアバターを直す',
    });
    expect(json.draft.evidence).toEqual(EVIDENCE_VIEW);
    expect(modelInputs.some((m) => m.includes('<evidence>') && m.includes('K-12'))).toBe(true);
  });

  test('根拠の取得が失敗しても下書きは出て、evidence は取得失敗になる', async () => {
    evidenceResult = new Error('down');
    try {
      const { status, json } = await postDraft({ text: 'rapitas のアバターを直す' });
      expect(status).toBe(200);
      expect(json.draft.title.length).toBeGreaterThan(0);
      expect(json.draft.evidence).toEqual({ status: 'unavailable', needsHuman: false, items: [] });
    } finally {
      evidenceResult = {
        status: 'ok',
        units: [],
        needsHuman: false,
        text: 'K-12',
        belowFloor: 0,
        droppedByLimit: 0,
        droppedByChars: 0,
      };
    }
  });
});

describe('POST /assistant/task-draft — 人への回付（task 1606 C6）', () => {
  test('根拠が人の判断を要するとき、下書きの evidence.needsHuman が true で届き、根拠の本文はモデルに渡る', async () => {
    const saved = evidenceResult;
    evidenceResult = {
      status: 'ok',
      units: [],
      needsHuman: true,
      text: 'K-3（2026-11-01、関連度 0.50）（K-4 と食い違い・人の判断が必要）',
      belowFloor: 0,
      droppedByLimit: 0,
      droppedByChars: 0,
    };
    modelInputs.length = 0;
    try {
      const { json } = await postDraft({ text: 'rapitas のアバターを直す' });
      expect(json.draft.evidence.needsHuman).toBe(true);
      expect(modelInputs.some((m) => m.includes('人の判断が必要'))).toBe(true);
    } finally {
      evidenceResult = saved;
    }
  });
});
