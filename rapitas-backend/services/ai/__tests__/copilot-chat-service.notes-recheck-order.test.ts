/**
 * copilot-chat-service note re-check order tests (nav78 design §2.3 steps 5–6, §2.8)
 *
 * Covers what the first review found the re-check missing:
 *   - a dropped task note's slot is refilled by the next task note, inside
 *     the one shared re-read budget (no separate task-note prefetch cap);
 *   - the re-check runs right before the model call, so a rewrite or delete
 *     while a linked page is being fetched never reaches the model;
 *   - the same-theme bonus follows the placement describePlacement resolves,
 *     and a note whose theme changed (text unchanged) is re-measured.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { noteSections, setupNoteChatMocks } from './copilot-note-chat.test-setup';
import {
  E,
  P,
  UNRELATED,
  addNote,
  body3000,
  emptyDb,
  linkToTask,
  seedKeywordNotes,
} from './copilot-note-memory.test-helpers';

const h = setupNoteChatMocks();
const { sendCopilotMessage } = await import('../copilot-chat-service');
const { ensureNoteLexicalIndex, resetNoteLexicalIndexes, invalidateNoteLexicalIndex, versionMark } =
  await import('../../notes/memory/note-lexical-index');
const { toBigramCodes, prepareLexicalQuery } = await import('../../memory/recall/lexical-index');

const refIds = (r: { references: Array<{ noteId: string }> }) => r.references.map((x) => x.noteId);
const lastInput = () => h.sent.at(-1)!.messages.at(-1)!.content;

/** What saveNote leaves behind: the new fields, a new version, a later updatedAt. */
function saveThroughVersion(id: string, fields: { title?: string; content?: string }): void {
  const note = h.state.db.notes.get(id)!;
  Object.assign(note, fields);
  note.version = `${note.version}-edited`;
  note.updatedAt = new Date(note.updatedAt.getTime() + 60_000);
  invalidateNoteLexicalIndex(null);
}

beforeEach(() => {
  h.state.db = emptyDb();
  h.sent.length = 0;
  resetNoteLexicalIndexes();
  seedKeywordNotes(h.state.db, null, 5);
});

describe('step 6 — dropped task notes are refilled from the next task note', () => {
  const linkTaskNotes = (count: number) => {
    const ids: string[] = [];
    for (let i = 1; i <= count; i++) {
      const id = `T${String(i).padStart(2, '0')}`;
      addNote(h.state.db, { id, title: `タスクメモ${i}`, content: body3000(E) }, i);
      ids.push(id);
    }
    linkToTask(h.state.db, 8, null, ids);
    return ids;
  };
  const unlink = (ids: string[]) => () => {
    h.state.db.links = h.state.db.links.filter((l) => !ids.includes(l.noteId));
  };

  test('the top four links removed: the fifth task note is passed', async () => {
    const ids = linkTaskNotes(5);
    await ensureNoteLexicalIndex(null);
    const out = await sendCopilotMessage({ message: P, taskId: 8 }, undefined, {
      beforeRecheck: unlink(ids.slice(0, 4)),
    });
    expect(refIds(out)).toEqual(['T05', 'K01', 'K02']);
  });

  test('the re-read budget (10) is shared: once spent, nothing more is filled', async () => {
    // T01–T09 unlinked: the 10 re-reads go to T01–T10 in step-5 order, so T10
    // is passed and no keyword note is ever confirmed (none is passed).
    const ids = linkTaskNotes(10);
    await ensureNoteLexicalIndex(null);
    const out = await sendCopilotMessage({ message: P, taskId: 8 }, undefined, {
      beforeRecheck: unlink(ids.slice(0, 9)),
    });
    expect(refIds(out)).toEqual(['T10']);
  });

  test('explicit, 2 keyword and 9 task notes, the first 8 unlinked: the 9th task note is passed', async () => {
    // Task notes that do not match the message, so the keyword candidates are K01 and K02 only.
    h.state.db = emptyDb();
    seedKeywordNotes(h.state.db, null, 2);
    const ids: string[] = [];
    for (let i = 1; i <= 9; i++) {
      const id = `T${String(i).padStart(2, '0')}`;
      addNote(h.state.db, { id, title: `記録${i}`, content: body3000('作業の記録') }, i);
      ids.push(id);
    }
    linkToTask(h.state.db, 8, null, ids);
    await ensureNoteLexicalIndex(null);
    const out = await sendCopilotMessage({ message: E, taskId: 8 }, undefined, {
      beforeRecheck: unlink(ids.slice(0, 8)),
    });
    // Step-5 order spends the 10 re-reads on T01–T09 and then K01; K02 is past the budget.
    expect(refIds(out)).toEqual(['T09', 'K01']);
  });
});

describe('step 6 runs just before the model call', () => {
  const page = '<html><head><title>記事</title></head><body><p>記事の本文です。</p></body></html>';
  const pageDeps = (during: () => void) => ({
    fetchImpl: (async () => {
      during();
      return new Response(page, { headers: { 'content-type': 'text/html' } });
    }) as unknown as typeof fetch,
    resolver: async () => ['93.184.216.34'],
    search: async () => [],
  });
  const history = [
    { role: 'user', content: P },
    { role: 'assistant', content: 'はい、どうぞ。' },
  ];
  const message = 'この記事もあわせて https://example.com/a';

  test('baseline: the previous turn passes K01–K03 next to the page', async () => {
    await ensureNoteLexicalIndex(null);
    const out = await sendCopilotMessage(
      { message, conversationHistory: history },
      pageDeps(() => {}),
    );
    expect(refIds(out)).toEqual(['K01', 'K02', 'K03']);
    expect(lastInput()).toContain('記事の本文です。');
  });

  test('a rewrite and a delete during the page fetch are not injected', async () => {
    await ensureNoteLexicalIndex(null);
    const out = await sendCopilotMessage(
      { message, conversationHistory: history },
      pageDeps(() => {
        saveThroughVersion('K01', UNRELATED);
        saveThroughVersion('K02', { content: `${E}\n第2版：会議は木曜。` });
        h.state.db.notes.delete('K03');
      }),
    );
    expect(refIds(out)).toEqual(['K02', 'K04', 'K05']);
    const sections = noteSections(lastInput());
    expect(sections[0].excerpt).toContain('第2版：会議は木曜。');
    expect(sections[0].excerpt).not.toContain('あああ');
    expect(lastInput()).not.toContain('ソラマメ計画メモ01');
    expect(lastInput()).not.toContain('ソラマメ計画メモ03');
  });
});

describe('b(n) follows the placement describePlacement resolves', () => {
  const THEME = 50;
  // An index whose idf puts the note's one bigram at 32% of the query's idf
  // mass: below τ (0.35) alone, above it with the same-theme bonus (0.05).
  const syntheticIndex = () => {
    const codes = toBigramCodes(prepareLexicalQuery(P));
    const c0 = codes[0];
    const w = (0.32 * (codes.length - 1)) / 0.68;
    const idf = new Map<number, number>();
    for (const c of codes) idf.set(c, c === c0 ? w : 1);
    const note = h.state.db.notes.get('B')!;
    return {
      docs: [
        {
          id: 'B',
          codes: Int32Array.of(c0),
          mark: versionMark(note),
          updatedAt: note.updatedAt.getTime(),
          themeId: note.themeId,
          categoryId: note.categoryId,
          folderId: note.folderId,
          eligible: true,
        },
      ],
      idf,
      unseenIdf: 1,
      builtAt: Date.now(),
    };
  };

  beforeEach(() => {
    h.state.db = emptyDb();
    h.state.db.themes.push({ id: THEME, workspaceId: null, name: 'テーマA', categoryId: null });
    h.state.db.themes.push({ id: 51, workspaceId: null, name: 'テーマB', categoryId: null });
    h.state.db.folders.push({ id: 7, workspaceId: null, name: 'フォルダ' });
    h.state.db.tasks.push({ id: 8, workspaceId: null, themeId: THEME, parentId: null, title: 't' });
    addNote(h.state.db, { id: 'B', title: 'ソラマメ', content: '本文', themeId: THEME });
  });

  const askB = (beforeRecheck?: () => void) => {
    const index = syntheticIndex();
    return sendCopilotMessage({ message: P, taskId: 8 }, undefined, {
      peekIndex: () => index,
      beforeRecheck,
    });
  };

  test('in the task theme: passed with the bonus', async () => {
    expect(refIds(await askB())).toEqual(['B']);
  });

  test('moved out of the theme before the re-check (same version): re-measured and dropped', async () => {
    const out = await askB(() => {
      Object.assign(h.state.db.notes.get('B')!, { themeId: null, folderId: 7 });
    });
    expect(refIds(out)).toEqual([]);
  });

  test('moved to another theme before the re-check: dropped', async () => {
    const out = await askB(() => {
      h.state.db.notes.get('B')!.themeId = 51;
    });
    expect(refIds(out)).toEqual([]);
  });
});
