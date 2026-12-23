/**
 * copilot-note-memory test helpers
 *
 * An in-memory stand-in for the tables ラピ's note access reads (Note,
 * NoteTaskLink, Task, Theme, Category, NoteFolder, UserSettings,
 * CopilotMessage), honouring the explicit `workspaceId` conditions the code
 * sends — so a missing condition shows up as a leak in the tests — and the
 * fixed data of nav78 design §4.1 (conditions 5–7).
 * Not a test file itself; imported by the note-access tests.
 */

/** A stored note. */
export interface FakeNote {
  id: string;
  workspaceId: number | null;
  title: string;
  content: string;
  version: string | null;
  updatedAt: Date;
  themeId: number | null;
  categoryId: number | null;
  folderId: number | null;
  source: string;
}

/** The in-memory database. */
export interface FakeDb {
  notes: Map<string, FakeNote>;
  links: Array<{ noteId: string; taskId: number; workspaceId: number | null }>;
  tasks: Array<{
    id: number;
    workspaceId: number | null;
    themeId: number | null;
    parentId: number | null;
    title: string;
  }>;
  themes: Array<{
    id: number;
    workspaceId: number | null;
    name: string;
    categoryId: number | null;
  }>;
  categories: Array<{ id: number; workspaceId: number | null; name: string }>;
  folders: Array<{ id: number; workspaceId: number | null; name: string }>;
  settings: Array<{ id: number; workspaceId: number | null; noteMemoryEnabled?: boolean }>;
  messages: Array<{ taskId: number | null; role: string; content: string; metadata: string }>;
}

/** An empty database. */
export function emptyDb(): FakeDb {
  return {
    notes: new Map(),
    links: [],
    tasks: [],
    themes: [],
    categories: [],
    folders: [],
    settings: [],
    messages: [],
  };
}

type Where = Record<string, unknown>;

/** The theme scope of a session-less read: the NULL partition, or any goal-linked theme. */
function goalThemeScope(where: Where, row: { workspaceId: number | null }): boolean | null {
  const or = where.OR as Array<{ workspaceId?: null; projectId?: { not: null } }> | undefined;
  const shaped = or?.length === 2 && or[0].workspaceId === null && or[1].projectId?.not === null;
  if (!shaped) return null;
  return row.workspaceId === null || (row as { projectId?: number | null }).projectId != null;
}

/** Strict workspace equality: undefined in the condition is a missing scope and matches nothing. */
function wsMatches(where: Where, row: { workspaceId: number | null }): boolean {
  if (!('workspaceId' in where)) {
    const scoped = goalThemeScope(where, row);
    if (scoped !== null) return scoped;
    throw new Error('query without an explicit workspaceId');
  }
  return (where.workspaceId ?? null) === row.workspaceId;
}

function idMatches(where: Where, id: string | number): boolean {
  const cond = where.id;
  if (cond === undefined) return true;
  if (typeof cond === 'object' && cond !== null && 'in' in cond) {
    return (cond as { in: Array<string | number> }).in.includes(id);
  }
  return cond === id;
}

function pick<T extends object>(row: T, select?: Record<string, unknown>): Record<string, unknown> {
  // A row's fields read by name; T itself has no index signature.
  const fields = row as unknown as Record<string, unknown>;
  if (!select) return { ...fields };
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(select)) {
    if (select[key] === true) out[key] = fields[key];
  }
  return out;
}

/**
 * A Prisma-shaped client over the fake database.
 *
 * @param db - The data / データ
 * @returns The client / クライアント
 */
export function fakePrisma(db: FakeDb) {
  const scopedFindMany =
    <R extends { id: number; workspaceId: number | null }>(rows: () => R[]) =>
    async (args: { where: Where; select?: Record<string, unknown> }) =>
      rows()
        .filter((r) => wsMatches(args.where, r) && idMatches(args.where, r.id))
        .map((r) => pick(r, args.select));
  return {
    note: {
      findMany: async (args: { where: Where; select: Record<string, unknown> }) => {
        const rows = [...db.notes.values()]
          .filter((n) => wsMatches(args.where, n) && idMatches(args.where, n.id))
          .sort((a, b) => (a.id < b.id ? -1 : 1));
        return rows.map((n) => {
          const out = pick(n, args.select);
          const links = args.select.taskLinks as { where: { taskId: number } } | undefined;
          if (links) {
            out.taskLinks = db.links
              .filter((l) => l.noteId === n.id && l.taskId === links.where.taskId)
              .map((l) => ({ taskId: l.taskId }));
          }
          return out;
        });
      },
    },
    noteTaskLink: {
      findMany: async (args: { where: { taskId: number; note: Where } }) =>
        db.links
          .filter((l) => l.taskId === args.where.taskId)
          .map((l) => db.notes.get(l.noteId))
          .filter((n): n is FakeNote => !!n && wsMatches(args.where.note, n))
          .map((note) => ({ note: { ...note } })),
    },
    task: {
      findFirst: async (args: { where: Where }) =>
        db.tasks.find((t) => wsMatches(args.where, t) && idMatches(args.where, t.id)) ?? null,
      findUnique: async (args: { where: { id: number } }) => {
        const t = db.tasks.find((x) => x.id === args.where.id);
        return t
          ? {
              ...t,
              status: 'in-progress',
              priority: 'medium',
              workflowStatus: null,
              haltReason: null,
              acceptanceCriteria: null,
              description: null,
              theme: null,
              comments: [],
              subtasks: [],
            }
          : null;
      },
    },
    workflowTransition: { findMany: async () => [] },
    theme: {
      findFirst: async (args: { where: Where }) =>
        db.themes.find((t) => wsMatches(args.where, t) && idMatches(args.where, t.id)) ?? null,
      findMany: scopedFindMany(() => db.themes),
    },
    category: { findMany: scopedFindMany(() => db.categories) },
    noteFolder: { findMany: scopedFindMany(() => db.folders) },
    userSettings: {
      findFirst: async (args: { where: Where }) =>
        db.settings.find((s) => wsMatches(args.where, s)) ?? null,
    },
    copilotMessage: {
      create: async ({
        data,
      }: {
        data: { taskId: number | null; role: string; content: string; metadata?: string };
      }) => {
        const row = { ...data, metadata: data.metadata ?? '{}' };
        db.messages.push(row);
        return row;
      },
      findMany: async () => [],
    },
  };
}

const DAY = 24 * 60 * 60 * 1000;
/** The fixed "now" the fixtures date notes from. */
export const BASE_TIME = Date.UTC(2026, 11, 1, 3, 0, 0);

/** §4.1 condition 5: the normal and explicit fixed messages. */
export const P = 'ソラマメ計画の進め方を確認したい';
export const E = `ノートを見て、${P}`;

/** A body: `firstLine`, a newline, then `fill` repeated to 3,000 characters in all. */
export function body3000(firstLine: string, fill = 'あ'): string {
  const head = `${firstLine}\n`;
  return head + fill.repeat(3000 - Array.from(head).length);
}

/** Add one note; `daysOld` counts back from BASE_TIME. */
export function addNote(
  db: FakeDb,
  note: Partial<FakeNote> & { id: string; title: string; content: string },
  daysOld = 0,
): FakeNote {
  const row: FakeNote = {
    workspaceId: null,
    version: `ver-${note.id}-1`,
    updatedAt: new Date(BASE_TIME - daysOld * DAY),
    themeId: null,
    categoryId: null,
    folderId: null,
    source: 'manual',
    ...note,
  };
  db.notes.set(row.id, row);
  return row;
}

/**
 * K01…Kn (K01 newest, one day apart) and 20 unrelated English notes, in one
 * workspace — the fixed data of §4.1 conditions 5 and 7.
 */
export function seedKeywordNotes(db: FakeDb, workspaceId: number | null, count: number): void {
  for (let i = 1; i <= count; i++) {
    const n = String(i).padStart(2, '0');
    addNote(
      db,
      { id: `K${n}`, workspaceId, title: `ソラマメ計画メモ${n}`, content: body3000(E) },
      i - 1,
    );
  }
  for (let i = 1; i <= 20; i++) {
    const n = String(i).padStart(2, '0');
    addNote(
      db,
      {
        id: `U${n}`,
        workspaceId,
        title: `weekly report ${n}`,
        content: `weekly report 2026 item ${n}`,
      },
      30 + i,
    );
  }
}

/** Link `ids` to `taskId`, creating the task when needed. */
export function linkToTask(
  db: FakeDb,
  taskId: number,
  workspaceId: number | null,
  ids: string[],
): void {
  if (!db.tasks.some((t) => t.id === taskId)) {
    db.tasks.push({
      id: taskId,
      workspaceId,
      themeId: null,
      parentId: null,
      title: `task ${taskId}`,
    });
  }
  for (const noteId of ids) db.links.push({ noteId, taskId, workspaceId });
}

/** The "unrelated content" of §4.1 condition 7. */
export const UNRELATED = { title: 'weekly report 99', content: 'weekly report 2026 item 99' };

/** A logger that discards everything (the real one needs pino). */
export function silentLoggerModule() {
  const logger = {
    info: () => {},
    debug: () => {},
    warn: () => {},
    error: () => {},
    trace: () => {},
    fatal: () => {},
    child: () => logger,
  };
  return {
    createLogger: () => logger,
    logger,
    getBackendLogFilePath: () => '/dev/null',
  };
}
