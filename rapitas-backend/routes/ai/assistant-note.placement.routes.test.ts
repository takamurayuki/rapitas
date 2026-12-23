/**
 * assistant-note.placement.routes tests
 *
 * The goal's theme is the note's destination even when the theme lives in
 * another workspace than a session-less request, and only then: draft, commit
 * and the placement reads run the real routes over the in-memory database.
 *
 * mock.module is process-global — run this file with --isolate.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';
import { createStage1Db, type Stage1Db } from '../../tests/helpers/notes-stage1-db';
import { json, request } from '../../tests/helpers/notes-stage1-seed';
import { runInWorkspace } from '../../services/tenancy/workspace-context';

type Row = Record<string, unknown>;

let db: Stage1Db = createStage1Db();
const prisma = new Proxy({}, { get: (_t, key) => db.prisma[key as string] });
mock.module('../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
}));
const reply = [
  `META: ${JSON.stringify({ diagramRequested: false, title: 'ノート', sources: [] })}`,
  '@@MARKDOWN\n## 段\n\n本文',
  '@@END',
].join('\n');
const realAi = { ...(await import('../../utils/ai-client')) };
mock.module('../../utils/ai-client', () => ({
  ...realAi,
  sendAIMessage: async () => ({ content: reply, tokensUsed: 0 }),
}));

const { assistantNoteRoutes } = await import('./assistant-note.routes');
const { notesRoutes } = await import('../memory/notes.routes');
const { notesStage1Routes } = await import('../memory/notes/notes-stage1.routes');
const { resolvePlacementTarget } = await import('../../services/notes/placement/placement-write');
const { describePlacement, lookupForNotes } =
  await import('../../services/notes/placement/describe-placement');
const notesApp = new Elysia().use(notesRoutes).use(notesStage1Routes);

const savedMode = process.env.RAPITAS_AUX_AI;
beforeEach(() => {
  process.env.RAPITAS_AUX_AI = 'api';
});
afterAll(() => {
  if (savedMode === undefined) delete process.env.RAPITAS_AUX_AI;
  else process.env.RAPITAS_AUX_AI = savedMode;
});

const GOAL = 3;
const DRAFT_ID = '11111111-2222-3333-4444-555555555555';
const NOTE_ID = `rapi-note-${DRAFT_ID}`;

const seed = (...themes: Row[]) => {
  db = createStage1Db({ theme: themes });
};
const theme = (id: number, workspaceId: number | null, projectId: number | null = GOAL) => ({
  id,
  workspaceId,
  projectId,
  name: `t${id}`,
});

async function draftThemeId(goalId: number | undefined, ws?: number) {
  const { status, body } = await request(
    assistantNoteRoutes,
    '/assistant/note/draft',
    json('POST', { text: 'ノートにまとめて', goalId }),
    ws,
  );
  expect(status).toBe(200);
  return (body.draft as { themeId: number | null }).themeId;
}

const commit = () =>
  request(
    assistantNoteRoutes,
    '/assistant/note/commit',
    json('POST', {
      confirmed: true,
      draftId: DRAFT_ID,
      title: 'ノート',
      content: '本文',
      goalId: GOAL,
    }),
  );

describe('ラピのノートの保存先（ゴールのテーマ）', () => {
  test('場面1: セッション無しで別区画のゴールのテーマが下書きに入る', async () => {
    seed(theme(10, 1));
    expect(await draftThemeId(GOAL)).toBe(10);
  });

  test('場面2: NULL 区画のテーマは今のまま', async () => {
    seed(theme(10, null));
    expect(await draftThemeId(GOAL)).toBe(10);
  });

  test('場面3: 同じ区画のセッションは今のまま', async () => {
    seed(theme(10, 1));
    expect(await draftThemeId(GOAL, 1)).toBe(10);
  });

  test('場面4: テーマが0件かゴール未指定なら未分類', async () => {
    seed(theme(10, 1, 99), theme(11, null, null));
    expect(await draftThemeId(GOAL)).toBeNull();
    expect(await draftThemeId(undefined)).toBeNull();
  });

  test.each([
    ['同じ区画', 1, 1],
    ['区画をまたぐ', 1, null],
  ])('場面4: 2件以上なら未分類（%s）', async (_, first, second) => {
    seed(theme(10, first), theme(11, second));
    expect(await draftThemeId(GOAL)).toBeNull();
  });

  test('別区画のセッションにはゴールのテーマを見せない', async () => {
    seed(theme(10, 1));
    expect(await draftThemeId(GOAL, 2)).toBeNull();
    await expect(
      runInWorkspace(2, () => resolvePlacementTarget(prisma as never, { kind: 'theme', id: 10 })),
    ).rejects.toMatchObject({ status: 404 });
  });

  test('ゴールにつながらない別区画のテーマは 404 のまま', async () => {
    seed(theme(10, 1, null));
    await expect(
      resolvePlacementTarget(prisma as never, { kind: 'theme', id: 10 }),
    ).rejects.toMatchObject({ status: 404 });
  });

  test('場面1: 確定保存がゴールのテーマに入る', async () => {
    seed(theme(10, 1));
    expect((await commit()).status).toBe(200);
    expect(db.find('note', { id: NOTE_ID })).toMatchObject({ themeId: 10, workspaceId: null });
  });

  test('テーマの照会が失敗した確定保存は 500 でノートを残さない', async () => {
    seed(theme(10, 1));
    (db.prisma.theme as { findMany: () => Promise<never> }).findMany = async () => {
      throw new Error('db down');
    };
    const { status, body } = await commit();
    expect(status).toBe(500);
    expect(body.error).toBe('note_save_failed');
    expect(db.rows('note')).toHaveLength(0);
  });

  test('検索の後にゴールから外れたテーマへの確定保存は 404 でノートを残さない', async () => {
    seed(theme(10, 1));
    const delegate = db.prisma.theme as { findMany: (args: unknown) => Promise<unknown> };
    const findMany = delegate.findMany;
    delegate.findMany = async (args) => {
      const found = await findMany(args);
      db.rows('theme')[0].projectId = null;
      return found;
    };
    const { status, body } = await commit();
    expect(status).toBe(404);
    expect(body.error).toBe('placement_target_not_found');
    expect(db.rows('note')).toHaveLength(0);
  });

  describe.each(['PUT', 'PATCH'])('手動移動（%s /notes/:id）', (method) => {
    const move = async (row: Row, ws?: number) => {
      db = createStage1Db({
        theme: [row],
        note: [{ id: 'n1', title: 'メモ', content: '本文', workspaceId: ws ?? null }],
      });
      const init = json(method, { placement: { kind: 'theme', id: 10 } });
      const { status } = await request(notesApp, '/notes/n1', init, ws);
      return { status, themeId: db.find('note', { id: 'n1' })?.themeId };
    };

    test('セッション無しは別区画のゴールのテーマへ移せる', async () => {
      expect(await move(theme(10, 1))).toEqual({ status: 200, themeId: 10 });
    });

    test.each([
      ['ゴールにつながらない別区画のテーマ', theme(10, 1, null), undefined],
      ['別区画のセッション', theme(10, 1), 2],
    ])('%s は 404 で移らない', async (_, row, ws) => {
      expect(await move(row, ws)).toEqual({ status: 404, themeId: null });
    });
  });

  test('保存したノートの置き場所はセッション無しだけテーマになる', async () => {
    seed(theme(10, 1));
    await commit();
    const placed = { kind: 'theme', themeId: 10, themeName: 't10', categoryId: null };

    // Production reads: the filtered list runs note-query.ts, the tree note-tree.ts.
    const list = await request(notesApp, '/notes?themeId=10');
    expect(list.body.notes).toMatchObject([{ id: NOTE_ID, placement: placed }]);
    const detail = await request(notesApp, `/notes/${NOTE_ID}`);
    expect((detail.body.note as Row).placement).toMatchObject(placed);
    const tree = await request(notesApp, '/notes/tree');
    expect(tree.body.tree).toMatchObject({
      uncategorized: { themes: [{ id: 10, noteCount: 1 }] },
      unclassified: { noteCount: 0 },
    });

    const other = await runInWorkspace(2, async () => {
      const note = { themeId: 10 };
      return describePlacement(note, await lookupForNotes(prisma as never, [note]));
    });
    expect(other).toEqual({ kind: 'none' });
  });
});
