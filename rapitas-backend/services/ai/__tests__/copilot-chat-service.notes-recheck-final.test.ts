/**
 * copilot-chat-service note re-check freshness tests (nav78 design §2.2, §2.3 steps 6–7)
 *
 * Covers what the second review found the re-check missing: the lazy
 * re-reads span several queries, so a note confirmed in an early round and
 * then rewritten, deleted, moved or unlinked before a later round is dropped
 * by the one last re-read, and the block is built from that last read.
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
const { ensureNoteLexicalIndex, resetNoteLexicalIndexes, invalidateNoteLexicalIndex } =
  await import('../../notes/memory/note-lexical-index');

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
