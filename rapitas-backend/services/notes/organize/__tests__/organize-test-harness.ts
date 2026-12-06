/**
 * organize-test-harness
 *
 * Shared plumbing for the folder organizer's scenario tests: run the
 * organizer against an in-memory database, read the run record and the
 * placement columns back, and wrap a database so chosen note writes throw
 * (the "書き込み層を差し替える" injection of §4.2 conditions 7 and 8) or run
 * a hook first (another writer's change between a check and a write).
 *
 * The test files mock config/database themselves (mock.module paths are
 * relative to the test file); this module only takes the database.
 */
import type { Stage1Db } from '../../../../tests/helpers/notes-stage1-db';
import { fixedNamer } from '../../../../tests/helpers/notes-organize-fixture';
import type { PrismaInstance } from '../../note-record';
import { runNoteOrganize, type OrganizeOptions } from '../organize-run';

type Row = Record<string, unknown>;

/** Placement columns of every note, keyed by id. */
export function placements(db: Stage1Db): Record<string, [unknown, unknown, unknown]> {
  return Object.fromEntries(
    db.rows('note').map((n) => [n.id as string, [n.themeId, n.categoryId, n.folderId]]),
  );
}

/** The latest run row. */
export function lastRun(db: Stage1Db): Row {
  const runs = db.rows('noteOrganizeRun');
  return runs[runs.length - 1] as Row;
}

/** The run row's reasons, parsed. */
export function reasons(run: Row): Record<string, number> {
  return JSON.parse(run.deferredReasons as string) as Record<string, number>;
}

/** Ids of notes in a folder, sorted. */
export function inFolder(db: Stage1Db, folderId: number): string[] {
  return db
    .rows('note')
    .filter((n) => n.folderId === folderId)
    .map((n) => n.id as string)
    .sort();
}

/** The folder named `name`, if any. */
export function folderNamed(db: Stage1Db, name: string): Row | undefined {
  return db.rows('noteFolder').find((f) => f.name === name);
}

/** A database view whose note moves throw for the ids `failing` returns true for. */
export function failingWrites(db: Stage1Db, failing: (noteId: string) => boolean): PrismaInstance {
  const inner = db.prisma as Record<string, unknown>;
  const note = inner.note as Record<string, (args: Row) => Promise<unknown>>;
  const wrappedNote = {
    ...note,
    async updateMany(args: Row) {
      const where = args.where as Row;
      const data = args.data as Row;
      if (typeof where.id === 'string' && 'folderId' in data && failing(where.id)) {
        throw new Error('injected write failure');
      }
      return note.updateMany(args);
    },
  };
  const view: Record<string, unknown> = { ...inner, note: wrappedNote };
  view.$transaction = async (arg: unknown) =>
    (inner.$transaction as (a: unknown) => Promise<unknown>)(
      typeof arg === 'function'
        ? (_tx: unknown) => (arg as (t: unknown) => Promise<unknown>)(view)
        : arg,
    );
  return view as unknown as PrismaInstance;
}

/** A hook around one delegate method: `next` runs the real call. */
export type DelegateHook = (args: Row, next: (args: Row) => Promise<unknown>) => Promise<unknown>;

/**
 * A database view whose chosen delegate methods run through hooks, inside
 * transactions too — the "書き込み層を差し替える" way to put another writer's
 * change between a check and the write that relies on it.
 *
 * @param db - The in-memory database / データベース
 * @param hooks - table → method → hook / 差し込み
 * @returns The view / 差し替えたクライアント
 */
export function hookedDb(
  db: Stage1Db,
  hooks: Record<string, Record<string, DelegateHook>>,
): PrismaInstance {
  const inner = db.prisma as Record<string, unknown>;
  const view: Record<string, unknown> = { ...inner };
  for (const [table, methods] of Object.entries(hooks)) {
    const delegate = inner[table] as Record<string, (args: Row) => Promise<unknown>>;
    const wrapped: Record<string, unknown> = { ...delegate };
    for (const [name, hook] of Object.entries(methods)) {
      wrapped[name] = (args: Row) => hook(args, (a) => delegate[name](a));
    }
    view[table] = wrapped;
  }
  view.$transaction = async (arg: unknown) =>
    (inner.$transaction as (a: unknown) => Promise<unknown>)(
      typeof arg === 'function'
        ? (_tx: unknown) => (arg as (t: unknown) => Promise<unknown>)(view)
        : arg,
    );
  return view as unknown as PrismaInstance;
}

/**
 * Run the organizer once with the §4.2 fixed namer.
 *
 * @param db - The database (or a failing view of it) / データベース
 * @param options - Clock / namer overrides / 時計・命名の差し替え
 */
export function organize(
  db: Stage1Db | PrismaInstance,
  options: Omit<OrganizeOptions, 'trigger'> = {},
) {
  const prisma = 'prisma' in (db as object) ? ((db as Stage1Db).prisma as unknown) : db;
  return runNoteOrganize(prisma as PrismaInstance, {
    nameFolder: fixedNamer(),
    ...options,
  });
}
