/**
 * assistant-note.routes tests
 *
 * The draft writes no note, the commit writes one only when confirmed, and the
 * note lands in the open goal's only theme. `saveNote` is the real one over an
 * in-memory database; the model and the page fetch are replaced.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createNoteMemoryDb } from '../../tests/helpers/note-memory-db';
import { promptGaps, PROMPT_COUNTEREXAMPLES } from '../../tests/helpers/note-prompt-contract';
import { isLegacyEditorHtml } from '../../services/notes/note-content-kind';

let db = createNoteMemoryDb();
let themes: { id: number; projectId: number; workspaceId: number | null }[] = [];
let audited: {
  capabilityId: string;
  status: string;
  argumentsJson?: string;
  resultJson?: string;
}[] = [];
/** What each model call was handed. */
let sent: { provider?: string; tools?: string; systemPrompt?: string }[] = [];
let reply: string | Error = '';
/** Fetch result per URL; a URL not listed here cannot be fetched. */
let pages: Record<string, { status: string; title: string }> = {};
let fetched: string[] = [];

/** Rows matching the equality and `in` conditions the services send. */
const find = (rows: Record<string, unknown>[], where: Record<string, unknown> = {}) =>
  rows.filter((row) =>
    Object.entries(where).every(([key, v]) =>
      v && typeof v === 'object'
        ? ((v as { in?: unknown[] }).in?.includes(row[key]) ?? true)
        : (row[key] ?? null) === v,
    ),
  );

const table = (rows: () => Record<string, unknown>[]) => ({
  findFirst: async (args: { where?: Record<string, unknown> }) =>
    find(rows(), args.where)[0] ?? null,
  findMany: async (args: { where?: Record<string, unknown>; take?: number }) =>
    find(rows(), args.where).slice(0, args.take),
});

const prisma = {
  get note() {
    return db.prisma.note;
  },
  theme: table(() => themes.map((t) => ({ ...t, name: 't', categoryId: null }))),
  category: table(() => []),
  noteFolder: table(() => []),
  assistantAction: {
    create: async ({ data }: { data: (typeof audited)[number] }) => {
      audited.push(data);
      return { id: audited.length };
    },
  },
};

const realDatabase = { ...(await import('../../config/database')) };
mock.module('../../config/database', () => ({ ...realDatabase, prisma }));
const realAi = { ...(await import('../../utils/ai-client')) };
mock.module('../../utils/ai-client', () => ({
  ...realAi,
  sendAIMessage: async (options: (typeof sent)[number]) => {
    sent.push(options);
    if (reply instanceof Error) throw reply;
    return { content: reply, tokensUsed: 0 };
  },
}));
const realFetcher = { ...(await import('../../services/ai/page-reading/page-fetcher')) };
mock.module('../../services/ai/page-reading/page-fetcher', () => ({
  ...realFetcher,
  fetchPage: async (url: string) => {
    fetched.push(url);
    return { url, ...(pages[url] ?? { status: 'failed', title: null }) };
  },
}));

const { assistantNoteRoutes } = await import('./assistant-note.routes');

const savedEnv = {
  mode: process.env.RAPITAS_AUX_AI,
  local: process.env.RAPITAS_ENABLE_LOCAL_LLM,
};
afterAll(() => {
  if (savedEnv.mode === undefined) delete process.env.RAPITAS_AUX_AI;
  else process.env.RAPITAS_AUX_AI = savedEnv.mode;
  if (savedEnv.local !== undefined) process.env.RAPITAS_ENABLE_LOCAL_LLM = savedEnv.local;
});

const BODY = '## 段\n\n命令を段に分ける。';
const REQUEST = 'パイプライン処理を図で解説してノートにまとめて';
const DRAFT_ID = '11111111-2222-3333-4444-555555555555';
const NOTE_ID = `rapi-note-${DRAFT_ID}`;

beforeEach(() => {
  process.env.RAPITAS_AUX_AI = 'cli';
  delete process.env.RAPITAS_ENABLE_LOCAL_LLM;
  db = createNoteMemoryDb();
  themes = [];
  audited = [];
  sent = [];
  pages = {};
  fetched = [];
  reply = modelReply(BODY);
});

type Part = ['MARKDOWN' | 'MERMAID', string];

/** A reply of ordered parts, as the model is told to write it. */
function partsReply(parts: Part[], urls: string[] = [], diagramRequested = true): string {
  const sources = urls.map((url) => ({ url, title: '作り話' }));
  const meta = { diagramRequested, title: 'パイプライン', sources };
  const blocks = parts.map(([kind, text]) => `@@${kind}\n${text}`);
  return [`META: ${JSON.stringify(meta)}`, ...blocks, '@@END'].join('\n');
}

/** One explanation and, unless `diagrams` is empty, the diagrams after it. */
function modelReply(
  body: string,
  urls = ['https://made-up.example/'],
  diagrams = ['flowchart LR\n  IF --> ID'],
): string {
  const figures = diagrams.map((code): Part => ['MERMAID', code]);
  return partsReply([['MARKDOWN', body], ...figures], urls);
}

const fence = (code: string) => `\`\`\`mermaid\n${code}\n\`\`\``;

interface Answer {
  success: boolean;
  error?: string;
  noteId?: string;
  alreadySaved?: boolean;
  draft: { draftId: string; title: string; content: string; themeId: number | null };
}

async function post(path: 'draft' | 'commit', body: unknown) {
  const res = await assistantNoteRoutes.handle(
    new Request(`http://localhost/assistant/note/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: (await res.json()) as Answer };
}

const commit = (extra: Record<string, unknown> = {}) =>
  post('commit', {
    confirmed: true,
    draftId: DRAFT_ID,
    title: 'パイプライン',
    content: BODY,
    ...extra,
  });

describe('POST /assistant/route（HTTP の入口）', () => {
  async function route(text: string, acceptsIntents?: string[]) {
    const { assistantQueryRoutes } = await import('./assistant-query.routes');
    const res = await assistantQueryRoutes.handle(
      new Request('http://localhost/assistant/route', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, acceptsIntents }),
      }),
    );
    expect(res.status).toBe(200);
    return (await res.json()) as { routed: boolean; intent?: string };
  }
  const WEB = ['status', 'reply', 'operate', 'note'];
  const NOTE_REPLY = '{"intent":"note","reason":"ノートの依頼"}';

  test('場面1: 図の解説の依頼はノートの下書きに振り分ける', async () => {
    reply = NOTE_REPLY;
    expect(await route(REQUEST, WEB)).toMatchObject({ routed: true, intent: 'note' });
    expect(sent).toHaveLength(1);
    expect(audited[0]).toMatchObject({ capabilityId: 'assistant.route', status: 'executed' });
    expect(db.notes.size).toBe(0);
  });

  test('場面1: note だけを受け取るクライアントにも note を返す', async () => {
    reply = NOTE_REPLY;
    expect((await route(REQUEST, ['note'])).intent).toBe('note');
  });

  test.each([
    ['note を含まない', ['status', 'reply', 'operate']],
    ['空の配列', []],
    ['欄が無い', undefined],
  ])('acceptsIntents が %s なら note にしない', async (_, accepts) => {
    expect((await route(REQUEST, accepts)).intent).not.toBe('note');
  });

  test('場面4: タスクの作成の依頼は note にしない', async () => {
    expect((await route('このタスクを作って', WEB)).intent).toBe('create');
  });

  test.each(['ノートにまとめといて', 'ノートに残したいんだけど'])(
    '規則に無い言い方はモデルが note を選べる: %s',
    async (text) => {
      reply = '{"intent":"note","reason":"ノートの依頼"}';
      expect((await route(text, WEB)).intent).toBe('note');
    },
  );

  test('否定の依頼は規則で note にせず、モデルの答えに従う', async () => {
    reply = '{"intent":"ask","reason":"探している"}';
    expect((await route('「ノートにまとめて」と書いた所を探して', WEB)).intent).toBe('ask');
    expect((await route('ノートにまとめてほしい？', WEB)).intent).toBe('ask');
  });

  test('「まとめて」を停止の依頼と読まない（note を受け取るクライアントだけ）', async () => {
    reply = '{"intent":"unknown","reason":"-"}';
    expect((await route('ノートにまとめてほしくない', WEB)).routed).toBe(false);
    expect((await route('ノートにまとめてほしくない', ['operate'])).intent).toBe('operate');
    expect((await route('1600 をまとめて止めて', WEB)).intent).toBe('operate');
  });

  test('note を受け取らないクライアントにはモデルの note を返さない', async () => {
    reply = '{"intent":"note","reason":"ノートの依頼"}';
    expect((await route('ノートに残したいんだけど', ['status'])).routed).toBe(false);
  });
});

describe('POST /assistant/note/draft の出典', () => {
  const A = 'https://a.example/';
  const B = 'https://b.example/';
  const ok = { status: 'ok', title: '頁A' };
  const partial = { status: 'partial', title: '頁B' };

  test.each([
    ['取得できる1件', { [A]: ok }, [A], [{ title: '頁A', url: A }]],
    ['成功と失敗が混在', { [A]: ok }, [B, A], [{ title: '頁A', url: A }]],
    ['partial', { [B]: partial }, [B], [{ title: '頁B', url: B }]],
  ])('%s は一覧と本文末尾に載る', async (_, results, urls, expected) => {
    pages = results;
    reply = modelReply(BODY, urls);
    const { json } = await post('draft', { text: REQUEST });
    const draft = json.draft as Answer['draft'] & { sources: unknown };
    expect(fetched).toEqual(urls);
    expect(draft.sources).toEqual(expected);
    const [{ title, url }] = expected;
    expect(draft.content.startsWith(`## 出典\n\n- [${title}](${url})\n\n`)).toBe(true);
    expect(draft.content).not.toContain('確かめられなかった');
    await commit({ content: draft.content });
    expect(db.notes.get(NOTE_ID)?.content).toBe(draft.content);
  });
});

describe('POST /assistant/note/draft', () => {
  test('場面5: 出典が無ければ URL を作らない', async () => {
    const { status, json } = await post('draft', { text: REQUEST });
    expect(status).toBe(200);
    expect(json.draft.content).toContain('確かめられなかった');
    expect(json.draft.content).not.toContain('http');
    expect(db.notes.size).toBe(0);
    expect(audited[0]).toMatchObject({ capabilityId: 'note.draft', status: 'proposed' });
  });

  test('生成失敗は502', async () => {
    reply = new Error('timeout');
    const { status, json } = await post('draft', { text: REQUEST });
    expect(status).toBe(502);
    expect(json.error).toBe('note_draft_failed');
    expect(audited[0]).toMatchObject({ capabilityId: 'note.draft', status: 'failed' });
  });

  test('図が作れなければ502 diagram_missing', async () => {
    reply = modelReply(BODY, [], []);
    const { status, json } = await post('draft', { text: REQUEST });
    expect(status).toBe(502);
    expect(json.error).toBe('diagram_missing');
  });
});

describe('POST /assistant/note/draft の部品', () => {
  const X = 'flowchart LR\n  IF --> ID';
  const Y = 'sequenceDiagram\n  ID->>EX: go';

  test('場面1: 図は説明の直後に1回だけ出る', async () => {
    reply = partsReply([
      ['MARKDOWN', '## 段に分ける\n\n説明A'],
      ['MERMAID', X],
      ['MARKDOWN', '## 実行\n\n説明B'],
      ['MERMAID', Y],
    ]);
    const { status, json } = await post('draft', { text: REQUEST });
    expect(status).toBe(200);
    expect(json.draft.content).toBe(
      [
        '## 出典\n\n- 確かめられなかった（取得できるページがありませんでした）',
        '---',
        '## 段に分ける\n\n説明A',
        fence(X),
        '## 実行\n\n説明B',
        fence(Y),
      ].join('\n\n'),
    );
    expect(json.draft.content.split(fence(X))).toHaveLength(2);
    expect(json.draft.content.split(fence(Y))).toHaveLength(2);
    expect(sent).toHaveLength(1);
  });

  test('場面2: 図が無ければ1回作り直して失敗する', async () => {
    reply = partsReply([['MARKDOWN', BODY]]);
    const { status, json } = await post('draft', { text: REQUEST });
    expect(status).toBe(502);
    expect(json.error).toBe('diagram_missing');
    expect(sent).toHaveLength(2);
  });

  test('場面3: 頼まれていなければ図なしで下書きになる', async () => {
    reply = partsReply([['MARKDOWN', BODY]], [], false);
    const { status, json } = await post('draft', { text: REQUEST });
    expect(status).toBe(200);
    expect(json.draft.content.endsWith(`---\n\n${BODY}`)).toBe(true);
    expect(sent).toHaveLength(1);
  });

  test('場面4: 確かめた出典1件は先頭の節に載る', async () => {
    pages = { 'https://a.example/': { status: 'ok', title: '頁A' } };
    reply = modelReply(BODY, ['https://a.example/']);
    const { json } = await post('draft', { text: REQUEST });
    expect(json.draft.content.startsWith('## 出典\n\n- [頁A](https://a.example/)\n\n')).toBe(true);
  });

  test('モデルに検索の読み込みと部品の形式を指示する', async () => {
    await post('draft', { text: REQUEST });
    expect(sent[0]).toMatchObject({ provider: 'ollama', tools: 'web' });
    const prompt = sent[0].systemPrompt ?? '';
    expect(prompt).toContain('ToolSearch');
    expect(prompt).toContain('select:WebSearch,WebFetch');
    expect(prompt).toContain('@@MARKDOWN');
    expect(prompt).toContain('@@MERMAID');
    expect(prompt).not.toContain('図は ```mermaid のコードブロックで書く');
    expect(promptGaps(prompt)).toEqual([]);
  });

  test.each(PROMPT_COUNTEREXAMPLES)('指示が欠けた文面は通さない: %s', async (_, damage) => {
    await post('draft', { text: REQUEST });
    const prompt = sent[0].systemPrompt ?? '';
    const damaged = damage(prompt);
    expect(damaged).not.toBe(prompt);
    expect(promptGaps(damaged)).not.toEqual([]);
  });
});

describe('POST /assistant/note/draft の出典と検索の記録（recordAction が書く監査行）', () => {
  const A = 'https://a.example/';
  const B = 'https://b.example/';
  const recorded = () => JSON.parse(audited.at(-1)?.resultJson ?? 'null');

  beforeEach(() => {
    pages = { [A]: { status: 'ok', title: '頁A' } };
  });

  test('成功の監査行に出典数と検索の可否が残る', async () => {
    reply = modelReply(BODY, [A, B]);
    const { json } = await post('draft', { text: REQUEST });
    expect(recorded()).toMatchObject({ offered: 2, verified: 1, searchable: true });
    expect(recorded().title).toBe('パイプライン');
    for (const key of ['offered', 'verified', 'searchable']) {
      expect(json.draft).not.toHaveProperty(key);
    }
  });

  test('図が2回とも無い失敗にも件数が残る', async () => {
    reply = modelReply(BODY, [A, B], []);
    await post('draft', { text: REQUEST });
    expect(audited.at(-1)).toMatchObject({ capabilityId: 'note.draft', status: 'failed' });
    expect(recorded()).toEqual({ offered: 2, verified: 1, searchable: true });
  });

  test('生成失敗にも件数と検索の可否が残る', async () => {
    reply = new Error('timeout');
    await post('draft', { text: REQUEST });
    expect(recorded()).toEqual({ offered: 0, verified: 0, searchable: true });
  });

  test('検索できない構成は searchable:false を残す', async () => {
    process.env.RAPITAS_AUX_AI = 'api';
    reply = modelReply(BODY, [A]);
    await post('draft', { text: REQUEST });
    expect(recorded()).toMatchObject({ offered: 1, verified: 0, searchable: false });
    expect(fetched).toEqual([]);
  });
});

describe('POST /assistant/note/commit', () => {
  test('場面2: 確定で図を含むノートが保存される', async () => {
    const { draft } = (await post('draft', { text: REQUEST })).json;
    const { status, json } = await post('commit', {
      confirmed: true,
      draftId: draft.draftId,
      title: draft.title,
      content: draft.content,
    });
    expect(status).toBe(200);
    const stored = db.notes.get(json.noteId ?? '');
    expect(stored?.content).toContain('```mermaid\nflowchart LR');
    expect(stored?.source).toBe('chat');
    expect(isLegacyEditorHtml(stored?.content ?? '')).toBe(false);
    expect(audited.at(-1)).toMatchObject({ capabilityId: 'note.save', status: 'executed' });
    expect(audited.at(-1)?.argumentsJson).not.toContain('flowchart');
  });

  test('本文の未確認 URL は下書きと確定保存の後も残る', async () => {
    const body = [
      BODY,
      '[参考]: https://ng.example/r を読むこと。',
      '[解答]: ア',
      '[悪](https://ng.example/) <https://ng.example/a> www.ng.example',
      '[r]: https://ng.example/def',
      '```SELECT 1``` の後に説明  ',
      '',
    ].join('\n\n');
    reply = modelReply(body);
    const { draft } = (await post('draft', { text: REQUEST })).json;
    expect(draft.content.startsWith('## 出典\n')).toBe(true);
    const figure = fence('flowchart LR\n  IF --> ID');
    expect(draft.content.endsWith(`\n\n---\n\n${body}\n\n${figure}`)).toBe(true);
    await commit({ content: draft.content });
    expect(db.notes.get(NOTE_ID)?.content).toBe(draft.content);
  });

  test('場面3: 確定しなければ保存しない', async () => {
    const { status, json } = await commit({ confirmed: false });
    expect(status).toBe(400);
    expect(json.error).toBe('confirmation_required');
    expect(db.notes.size).toBe(0);
    expect(audited[0]).toMatchObject({ capabilityId: 'note.save', status: 'refused' });
  });

  test('二度目の確定は書き直さない', async () => {
    await commit();
    const again = await commit({ title: '別の題' });
    expect(again.json).toMatchObject({ success: true, noteId: NOTE_ID, alreadySaved: true });
    expect(db.notes.get(NOTE_ID)?.title).toBe('パイプライン');
  });

  test('同じ下書きを同時に確定しても1件', async () => {
    const results = await Promise.all([commit(), commit()]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(db.notes.size).toBe(1);
  });

  test('旧エディタの HTML は保存しない', async () => {
    const { status, json } = await commit({ content: '<div>x</div>' });
    expect(status).toBe(400);
    expect(json.error).toBe('legacy_html_content');
    expect(db.notes.size).toBe(0);
  });
});

describe('保存先', () => {
  const theme = (id: number, projectId = 7) => ({ id, projectId, workspaceId: null });

  test.each([
    ['テーマ1件', 7, [theme(3), theme(4, 8)], 3],
    ['ゴールなし', undefined, [theme(3)], null],
    ['テーマ0件', 7, [theme(4, 8)], null],
    ['テーマ複数', 7, [theme(3), theme(4)], null],
  ])('保存先: %s', async (_, goalId, rows, expected) => {
    themes = rows;
    const drafted = await post('draft', { text: REQUEST, goalId });
    expect(drafted.json.draft.themeId).toBe(expected);
    await commit({ goalId });
    expect(db.notes.get(NOTE_ID)?.themeId ?? null).toBe(expected);
  });
});

describe('ルートの登録', () => {
  test('ルートの集約にノートのルートが含まれる', async () => {
    const { aiDomainRoutes } = await import('./index');
    const paths = aiDomainRoutes.routes.map((r) => r.path);
    expect(paths).toContain('/assistant/note/draft');
    expect(paths).toContain('/assistant/note/commit');
  });
});
