/**
 * organize-naming.test
 *
 * nav78 §4.2 completion conditions 4 and 7(e), and the namer itself:
 * a generated name equal to an existing folder's is never taken as "the same
 * line" — only notes that meet θ / δ for that folder go in, the rest stay
 * (`name_conflict`); a failed name leaves the group for later
 * (`naming_failed`); deferredCount always equals the sum of the reasons. The
 * namer reads `NAME:` (or the first line) of a Haiku reply and fails on an
 * empty one.
 *
 * mock.module is process-global — run this file with --isolate.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import type { Stage1Db } from '../../../../tests/helpers/notes-stage1-db';

let db: Stage1Db;
const prismaProxy = new Proxy({}, { get: (_t, key) => db.prisma[key as string] });
mock.module('../../../../config/database', () => ({
  prisma: prismaProxy,
  ensureDatabaseConnection: async () => {},
}));
let reply = 'NAME: 旅行の計画';
const sent: { model?: string; systemPrompt?: string; messages?: { content: string }[] }[] = [];
mock.module('../../../../utils/ai-client', () => ({
  sendAIMessage: async (req: (typeof sent)[number]) => {
    sent.push(req);
    return { content: reply };
  },
}));

const { lineNotes, organizeDb } = await import('../../../../tests/helpers/notes-organize-fixture');
const { organize, lastRun, reasons, inFolder } = await import('./organize-test-harness');
const { generateFolderName, parseFolderNameReply, FolderNamingError } =
  await import('../organize-naming');

type Row = Record<string, unknown>;
const sum = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b, 0);

describe('4 a name match is not a line match', () => {
  beforeEach(() => {
    // A person's folder「G系統」 holds B notes; the G group is generated the same name.
    db = organizeDb({
      folders: [{ id: 1, name: 'G系統' }],
      notes: [
        ...lineNotes('B', 3, { prefix: 'HB', extra: { folderId: 1 } }),
        ...lineNotes('G', 4, { offset: 10 }),
      ],
    });
  });

  it('leaves the group in 未分類 and counts it as name_conflict', async () => {
    const result = await organize(db);
    expect(inFolder(db, 1)).toEqual(['HB001', 'HB002', 'HB003']);
    for (const id of ['G001', 'G002', 'G003', 'G004']) {
      expect((db.find('note', { id }) as Row).folderId).toBeNull();
    }
    expect(result.createdFolders).toEqual([]);
    expect(db.rows('noteFolder')).toHaveLength(1);
    expect(lastRun(db)).toMatchObject({ status: 'partial', deferredCount: 4 });
    expect(reasons(lastRun(db))).toEqual({ name_conflict: 4 });
  });

  it('does not pour a second group into a folder the same run just made under that name', async () => {
    db = organizeDb({ notes: [...lineNotes('G', 3), ...lineNotes('X', 2, { offset: 10 })] });
    const result = await organize(db, { nameFolder: async () => '同じ名前' });
    expect(result.createdFolders.map((f) => f.name)).toEqual(['同じ名前']);
    const made = result.createdFolders[0].id;
    expect(inFolder(db, made)).toEqual(['G001', 'G002', 'G003']);
    expect(reasons(lastRun(db))).toEqual({ name_conflict: 2 });
    expect((db.find('note', { id: 'X001' }) as Row).folderId).toBeNull();
  });
});

describe('7(e) no partial without counts', () => {
  it('counts a failed name as naming_failed for the whole group', async () => {
    db = organizeDb({ notes: lineNotes('G', 4) });
    const result = await organize(db, {
      nameFolder: async () => {
        throw new FolderNamingError('none');
      },
    });
    expect(result.status).toBe('partial');
    expect(result.deferredReasons).toEqual({ naming_failed: 4 });
    expect(result.deferredCount).toBe(4);
    expect(lastRun(db).deferredCount).toBe(sum(reasons(lastRun(db))));
    expect(db.rows('noteFolder')).toHaveLength(0);
  });

  it('keeps deferredCount equal to the sum of reasons on a name conflict', async () => {
    db = organizeDb({
      folders: [{ id: 1, name: 'G系統' }],
      notes: [
        ...lineNotes('B', 2, { prefix: 'HB', extra: { folderId: 1 } }),
        ...lineNotes('G', 3, { offset: 5 }),
      ],
    });
    await organize(db);
    expect(reasons(lastRun(db))).toEqual({ name_conflict: 3 });
    expect(lastRun(db).deferredCount).toBe(3);
  });
});

describe('the namer', () => {
  it('reads the NAME line, else the first line, and trims decoration', () => {
    expect(parseFolderNameReply('NAME: 旅行の計画')).toBe('旅行の計画');
    expect(parseFolderNameReply('説明です\nNAME:「家計簿」')).toBe('家計簿');
    expect(parseFolderNameReply('\n\n# 読書メモ\n')).toBe('読書メモ');
    expect(parseFolderNameReply('   ')).toBe('');
    expect(Array.from(parseFolderNameReply(`NAME: ${'あ'.repeat(80)}`))).toHaveLength(30);
  });

  it('asks Haiku with the notes as data and the names to avoid', async () => {
    reply = 'NAME: 旅行の計画';
    const name = await generateFolderName({
      notes: [{ title: '京都', content: '清水寺に行く' }],
      avoid: ['雑記'],
    });
    expect(name).toBe('旅行の計画');
    const req = sent[sent.length - 1];
    expect(req.model).toBe('claude-haiku-4-5-20251001');
    expect(req.messages?.[0].content).toContain('使わない名前: 雑記');
    expect(req.messages?.[0].content).toContain('清水寺に行く');
    expect(req.systemPrompt).toContain('NAME:');
  });

  it('fails on a reply with no name', async () => {
    reply = '  ';
    await expect(generateFolderName({ notes: [], avoid: [] })).rejects.toBeInstanceOf(
      FolderNamingError,
    );
  });
});
