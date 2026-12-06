/**
 * OrganizeSnapshot
 *
 * The start-of-run read of the folder organizer (nav78 §3.1, §3.5 進め方1):
 * every note, folder, placement record and carry-over record of one
 * workspace, each read with an explicit `workspaceId` condition, plus the
 * target rule of §3.1 as both a predicate over that snapshot and the `where`
 * fragment the conditional move re-checks at write time.
 *
 * Not responsible for classification or writes.
 */
import type { PrismaInstance } from '../../note-record';
import { ORGANIZE_SOURCES } from '../organize-config';

/** A note as the organizer reads it. */
export interface SnapshotNote {
  id: string;
  title: string;
  content: string;
  tags: string;
  docType: string | null;
  version: string | null;
  createdAt: Date;
  updatedAt: Date;
  themeId: number | null;
  categoryId: number | null;
  folderId: number | null;
  sourceTaskId: number | null;
  followsTask: boolean;
  source: string | null;
  organizeExempt: boolean;
  /** Whether any NoteTaskLink row exists for the note. */
  linked: boolean;
}

/** A carry-over record (NoteOrganizeCarryover). */
export interface CarryoverRow {
  noteId: string;
  folderId: number | null;
  seedNoteId: string | null;
  failCount: number;
  lastFailedAt: Date | null;
  failedAtVersion: string | null;
  runId: number;
}

/** Everything a run plans from. */
export interface OrganizeSnapshot {
  workspaceId: number | null;
  notes: SnapshotNote[];
  folders: { id: number; name: string }[];
  /** NoteAutoOrganization by note id: the folder the organizer placed it in. */
  records: Map<string, { folderId: number }>;
  carryovers: CarryoverRow[];
}

/** Which kind of target a note is, if any (§3.1). */
export type TargetKind = 'unclassified' | 'organized';

interface RawNote extends Omit<SnapshotNote, 'linked' | 'organizeExempt'> {
  organizeExempt?: boolean | null;
  taskLinks?: unknown[];
}

/**
 * Read the workspace's notes, folders, placement records and carry-overs.
 *
 * @param db - Client / クライアント
 * @param workspaceId - The workspace (null = NULL partition) / ワークスペース
 * @returns The snapshot / スナップショット
 */
export async function loadOrganizeSnapshot(
  db: PrismaInstance,
  workspaceId: number | null,
): Promise<OrganizeSnapshot> {
  const rows = (await db.note.findMany({
    where: { workspaceId },
    select: {
      id: true,
      title: true,
      content: true,
      tags: true,
      docType: true,
      version: true,
      createdAt: true,
      updatedAt: true,
      themeId: true,
      categoryId: true,
      folderId: true,
      sourceTaskId: true,
      followsTask: true,
      source: true,
      organizeExempt: true,
      taskLinks: { select: { taskId: true }, take: 1 },
    },
  })) as RawNote[];
  const folders = (await db.noteFolder.findMany({
    where: { workspaceId },
    select: { id: true, name: true },
    orderBy: [{ id: 'asc' }],
  })) as { id: number; name: string }[];
  const records = (await db.noteAutoOrganization.findMany({
    where: { workspaceId },
    select: { noteId: true, folderId: true },
  })) as { noteId: string; folderId: number }[];
  const carryovers = (await db.noteOrganizeCarryover.findMany({
    where: { workspaceId },
    select: {
      noteId: true,
      folderId: true,
      seedNoteId: true,
      failCount: true,
      lastFailedAt: true,
      failedAtVersion: true,
      runId: true,
    },
  })) as CarryoverRow[];
  return {
    workspaceId,
    notes: rows.map(({ taskLinks, organizeExempt, ...rest }) => ({
      ...rest,
      organizeExempt: organizeExempt === true,
      linked: (taskLinks?.length ?? 0) > 0,
    })),
    folders,
    records: new Map(records.map((r) => [r.noteId, { folderId: r.folderId }])),
    carryovers,
  };
}

const ALLOWED_SOURCES: readonly string[] = ORGANIZE_SOURCES;

/**
 * Whether the organizer may move this note now, and from where (§3.1):
 * no task link, no sourceTaskId, not following, an allowed source, not
 * exempt, and either 未分類 or in an existing folder of this workspace that
 * the organizer's own record names.
 *
 * NOTE: placement is judged on the three columns, not on describePlacement:
 * a dangling themeId reads as 未分類 there, but moving it would mean
 * clearing themeId, which the organizer never writes (§3.3 変える範囲).
 *
 * @param note - The note / ノート
 * @param snapshot - The run's snapshot / スナップショット
 * @returns The target kind, or null when it is not a target / 対象の種類（対象外は null）
 */
export function targetKind(note: SnapshotNote, snapshot: OrganizeSnapshot): TargetKind | null {
  if (note.linked || note.sourceTaskId !== null || note.followsTask) return null;
  if (note.source === null || !ALLOWED_SOURCES.includes(note.source)) return null;
  if (note.organizeExempt) return null;
  if (note.themeId !== null || note.categoryId !== null) return null;
  if (note.folderId === null) return 'unclassified';
  if (!snapshot.folders.some((f) => f.id === note.folderId)) return null;
  return snapshot.records.get(note.id)?.folderId === note.folderId ? 'organized' : null;
}

/**
 * The §3.1 conditions a move re-checks in its own `updateMany` (the
 * workspace, the read folderId and updatedAt, and condition 8 through
 * placedByOrganizerWhere are added by the writer).
 *
 * @returns A `where` fragment / where 条件の断片
 */
export function targetWhere() {
  return {
    taskLinks: { none: {} },
    sourceTaskId: null,
    followsTask: false,
    source: { in: [...ORGANIZE_SOURCES] },
    themeId: null,
    categoryId: null,
    organizeExempt: false,
  };
}

/**
 * §3.1 condition 8 as a `where` fragment of the move itself: a note read in a
 * folder is the organizer's to move only while its NoteAutoOrganization row
 * still names that folder. Nothing is added for a note read in 未分類.
 *
 * @param folderId - The folder the note was read in (null = 未分類) / 評価時のフォルダ
 * @returns A `where` fragment / where 条件の断片
 */
export function placedByOrganizerWhere(folderId: number | null) {
  return folderId === null ? {} : { autoOrganization: { is: { folderId } } };
}

/**
 * The mark a failure is pinned to: `version`, or `updatedAt` on a row that
 * has none (§3.5 failedAtVersion). Same shape as ラピ's note index mark.
 *
 * @param note - The note's version and update time / 版と更新日時
 * @returns The mark / 版の印
 */
export function failureMark(note: { version: string | null; updatedAt: Date }): string {
  return note.version ? `v:${note.version}` : `u:${note.updatedAt.getTime()}`;
}
