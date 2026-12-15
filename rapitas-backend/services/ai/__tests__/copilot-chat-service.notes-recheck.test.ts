/**
 * copilot-chat-service note re-check tests (nav78 design §4.1 condition 7)
 *
 * A hook between choosing the candidates (§2.3 step 5) and re-reading them
 * (step 6) changes the data the way a concurrent save, delete or move would,
 * and the test checks which notes reach the model.
 *
 * NOTE: "Rewritten through saveNote" is reproduced by what saveNote does to
 * the row — new content, a new `version`, a later `updatedAt` — plus the
 * index drop it triggers; the real saveNote needs the full Prisma client.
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
const { ensureNoteLexicalIndex, resetNoteLexicalIndexes, invalidateNoteLexicalIndex } =
  await import('../../notes/memory/note-lexical-index');
const { scoreNote } = await import('../copilot-note-memory');
const { toBigramCodes, prepareLexicalQuery } = await import('../../memory/recall/lexical-index');
const { noteDocCodes } = await import('../../notes/memory/note-lexical-index');

type Hook = () => void;
const ask = async (message: string, hook?: Hook, taskId?: number) => {
  await ensureNoteLexicalIndex(null);
  return sendCopilotMessage({ message, taskId }, undefined, {
    beforeRecheck: hook ? () => hook() : undefined,
  });
};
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

describe('condition 7 — re-check just before injection', () => {
  test('baseline: P passes K01–K03', async () => {
    expect(refIds(await ask(P))).toEqual(['K01', 'K02', 'K03']);
  });

  test('the unrelated content really scores 0 against P', async () => {
    const index = await ensureNoteLexicalIndex(null);
    const q = [{ codes: toBigramCodes(prepareLexicalQuery(P)), weight: 1 }];
    expect(scoreNote(q, noteDocCodes(UNRELATED.title, UNRELATED.content), index, 0).score).toBe(0);
  });

  test('(a) a deleted note is replaced by the next one', async () => {
    expect(refIds(await ask(P, () => h.state.db.notes.delete('K01')))).toEqual([
      'K02',
      'K03',
      'K04',
    ]);
  });

  test('(a) two deleted notes are replaced in order', async () => {
    const hook = () => {
      h.state.db.notes.delete('K01');
      h.state.db.notes.delete('K02');
    };
    expect(refIds(await ask(P, hook))).toEqual(['K03', 'K04', 'K05']);
  });

  test('(b) a related rewrite stays, and its excerpt comes from the new body', async () => {
    const rewritten = `${E}\n第2版：会議は木曜。${'い'.repeat(3000)}`.slice(0, 3000);
    const out = await ask(P, () => saveThroughVersion('K02', { content: rewritten }));
    expect(refIds(out)).toEqual(['K01', 'K02', 'K03']);
    expect(noteSections(lastInput())[1].excerpt).toContain('第2版：会議は木曜。');
  });

  test('(c) a rewrite to unrelated content is dropped and the next one moves up', async () => {
    const out = await ask(P, () => saveThroughVersion('K02', UNRELATED));
    expect(refIds(out)).toEqual(['K01', 'K03', 'K04']);
    expect(lastInput()).not.toContain('weekly report');
  });

  test('(d) a row without a version is compared by updatedAt', async () => {
    h.state.db.notes.get('K03')!.version = null;
    resetNoteLexicalIndexes();
    const hook = () => {
      const k03 = h.state.db.notes.get('K03')!;
      Object.assign(k03, { content: UNRELATED.content });
      k03.updatedAt = new Date(k03.updatedAt.getTime() + 60_000);
    };
    const out = await ask(P, hook);
    expect(refIds(out)).toEqual(['K01', 'K02', 'K04']);
  });

  test('(e) a note moved to another workspace is not passed', async () => {
    const out = await ask(P, () => {
      h.state.db.notes.get('K03')!.workspaceId = 2;
    });
    expect(refIds(out)).toEqual(['K01', 'K02', 'K04']);
  });

  describe('(f) task notes are not re-scored', () => {
    beforeEach(() => {
      addNote(h.state.db, { id: 'T1', title: 'ソラマメ計画タスクメモ1', content: body3000(E) });
      linkToTask(h.state.db, 8, null, ['T1']);
    });

    test('baseline: [T1, K01, K02]', async () => {
      expect(refIds(await ask(P, undefined, 8))).toEqual(['T1', 'K01', 'K02']);
    });

    test('an unrelated rewrite still passes, with the new body', async () => {
      const out = await ask(P, () => saveThroughVersion('T1', UNRELATED), 8);
      expect(refIds(out)).toEqual(['T1', 'K01', 'K02']);
      expect(noteSections(lastInput())[0].excerpt).toBe('weekly report 2026 item 99');
    });

    test('an unlinked task note is dropped and K03 fills the slot', async () => {
      const out = await ask(
        P,
        () => {
          h.state.db.links = h.state.db.links.filter((l) => l.noteId !== 'T1');
        },
        8,
      );
      expect(refIds(out)).toEqual(['K01', 'K02', 'K03']);
    });
  });
});
