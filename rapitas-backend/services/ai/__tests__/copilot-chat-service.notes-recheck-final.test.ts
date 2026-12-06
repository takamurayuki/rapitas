/**
 * copilot-chat-service note re-check freshness tests (nav78 design §2.2, §2.3 steps 6–7)
 *
 * Covers what the second review found the re-check missing:
 *   - the lazy re-reads span several queries, so a note confirmed in an early
 *     round and then rewritten, deleted, moved or unlinked before a later
 *     round is dropped by the one last re-read, and the block is built from
 *     that last read;
 *   - the task's effective theme is resolved again at the re-check, so a theme
 *     change while a linked page is being fetched re-measures b(n).
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import type { PrismaInstance } from '../../notes/note-record';
import { setupNoteChatMocks } from './copilot-note-chat.test-setup';
import {
  P,
  UNRELATED,
  addNote,
  body3000,
  emptyDb,
  fakePrisma,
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

/** The fake database, with `beforeRead(n)` run before the n-th note re-read query. */
function dbWithReadHook(beforeRead: (call: number) => void): PrismaInstance {
  const base = fakePrisma(h.state.db);
  let calls = 0;
  const findMany = base.note.findMany;
  return {
    ...base,
    note: {
      findMany: async (args: Parameters<typeof findMany>[0]) => {
        calls += 1;
        beforeRead(calls);
        return findMany(args);
      },
    },
  } as unknown as PrismaInstance;
}

describe('the last re-read after the lazy rounds', () => {
  // Normal limits (3 notes, 2 from the task). T01 is unlinked before the first
  // round, so the first round confirms T02 and K01 and a second round reads T03.
  beforeEach(() => {
    h.state.db = emptyDb();
    h.sent.length = 0;
    resetNoteLexicalIndexes();
    seedKeywordNotes(h.state.db, null, 5);
    h.state.db.folders.push({ id: 7, workspaceId: null, name: 'フォルダ' });
    const ids = ['T01', 'T02', 'T03'];
    ids.forEach((id, i) =>
      addNote(h.state.db, { id, title: `記録${i + 1}`, content: body3000('作業の記録') }, i + 1),
    );
    linkToTask(h.state.db, 8, null, ids);
  });

  const unlink = (id: string) => {
    h.state.db.links = h.state.db.links.filter((l) => l.noteId !== id);
  };
  const ask = (beforeSecondRound: () => void) =>
    sendCopilotMessage({ message: P, taskId: 8 }, undefined, {
      beforeRecheck: () => unlink('T01'),
      db: dbWithReadHook((call) => {
        if (call === 2) beforeSecondRound();
      }),
    });

  test('baseline: T02, T03 and K01 pass', async () => {
    await ensureNoteLexicalIndex(null);
    expect(refIds(await ask(() => {}))).toEqual(['T02', 'T03', 'K01']);
  });

  test('confirmed in the first round, rewritten / unlinked before the second: dropped', async () => {
    await ensureNoteLexicalIndex(null);
    const out = await ask(() => {
      const k01 = h.state.db.notes.get('K01')!;
      Object.assign(k01, UNRELATED, { version: `${k01.version}-edited` });
      invalidateNoteLexicalIndex(null);
      unlink('T02');
    });
    expect(refIds(out)).toEqual(['T03']);
    expect(lastInput()).not.toContain('ソラマメ計画メモ01');
    expect(lastInput()).not.toContain('記録2');
  });

  test('confirmed in the first round, deleted / moved before the second: dropped', async () => {
    await ensureNoteLexicalIndex(null);
    const out = await ask(() => {
      h.state.db.notes.delete('K01');
      h.state.db.notes.get('T02')!.folderId = 7;
    });
    expect(refIds(out)).toEqual(['T03']);
    expect(lastInput()).not.toContain('ソラマメ計画メモ01');
  });
});

describe('the task’s effective theme is resolved again at the re-check', () => {
  const THEME = 50;
  const page = '<html><head><title>記事</title></head><body><p>記事の本文です。</p></body></html>';
  const message = `${P} https://example.com/a`;
  const pageDeps = (during: () => void) => ({
    fetchImpl: (async () => {
      during();
      return new Response(page, { headers: { 'content-type': 'text/html' } });
    }) as unknown as typeof fetch,
    resolver: async () => ['93.184.216.34'],
    search: async () => [],
  });
  // An index whose idf puts the note's one bigram at 32% of the message's idf
  // mass: below τ (0.35) alone, above it with the same-theme bonus (0.05).
  const syntheticIndex = () => {
    const codes = toBigramCodes(prepareLexicalQuery(message));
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
    h.sent.length = 0;
    h.state.db.themes.push({ id: THEME, workspaceId: null, name: 'テーマA', categoryId: null });
    h.state.db.themes.push({ id: 51, workspaceId: null, name: 'テーマB', categoryId: null });
    h.state.db.tasks.push({ id: 8, workspaceId: null, themeId: THEME, parentId: null, title: 't' });
    addNote(h.state.db, { id: 'B', title: 'ソラマメ', content: '本文', themeId: THEME });
  });

  const askB = (during: () => void) => {
    const index = syntheticIndex();
    return sendCopilotMessage({ message, taskId: 8 }, pageDeps(during), {
      peekIndex: () => index,
    });
  };

  test('baseline: the note in the task theme passes with the bonus', async () => {
    expect(refIds(await askB(() => {}))).toEqual(['B']);
    expect(lastInput()).toContain('記事の本文です。');
  });

  test('the task’s theme changes during the page fetch: re-measured without the bonus and dropped', async () => {
    const out = await askB(() => {
      h.state.db.tasks.find((t) => t.id === 8)!.themeId = 51;
    });
    expect(refIds(out)).toEqual([]);
  });
});
