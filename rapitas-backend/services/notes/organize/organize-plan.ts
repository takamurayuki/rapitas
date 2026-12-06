/**
 * OrganizePlan
 *
 * Turns the start-of-run snapshot into the ordered move plan of one
 * folder-organizer run (nav78 §3.5 進め方): the target notes, the carry-over
 * validation, the classification, and then the two halves —
 *
 * - first half (no failure history): (a) continuations of split groups by
 *   their record's runId, (b) moves to existing folders by fit, (c) new-folder
 *   groups in their creation order;
 * - second half (failure history): the same items with failCount ≥ 1, fewest
 *   failures first, then the first-half order; a group whose seed has a
 *   history is started here as a whole.
 *
 * Groups past the per-run folder cap are not planned (`folder_cap`), held
 * notes are not planned (`failure_held`).
 *
 * Not responsible for writing — see organize-executor.
 */
import type { PrismaInstance } from '../note-record';
import { MAX_NEW_FOLDERS_PER_RUN } from './organize-config';
import {
  SimilarityCache,
  buildSimilarityModel,
  classifyTargets,
  noteFeatures,
  type ClassifyFolder,
  type ClassifyNote,
  type OrganizeFeatures,
} from './classify';
import { targetKind, validateCarryovers, type OrganizeSnapshot, type SnapshotNote } from './store';

/** A move to a known folder. */
export interface PlannedMove {
  kind: 'move';
  noteId: string;
  folderId: number;
  /** The destination was created by the organizer for this note's group. */
  folderCreated: boolean;
  failCount: number;
  rank: number;
  /** Set when the destination is a group this run creates (index into groups). */
  groupIndex?: number;
}

/** A new-folder group to start. */
export interface PlannedGroup {
  kind: 'group';
  groupIndex: number;
  /** The seed's failCount (0 = started in the first half). */
  failCount: number;
  rank: number;
}

/** One item of either half. */
export type PlanItem = PlannedMove | PlannedGroup;

/** The run's plan. */
export interface OrganizePlan {
  notes: Map<string, SnapshotNote>;
  groups: ClassifyNote[][];
  first: PlanItem[];
  second: PlanItem[];
  /** Notes of groups past the folder cap. */
  folderCapped: string[];
  /** Notes held after repeated failures. */
  held: string[];
  /** Features of every note, for the 409 re-check. */
  features: Map<string, OrganizeFeatures>;
  folders: ClassifyFolder[];
  cache: SimilarityCache;
}

/**
 * Build the plan of one run.
 *
 * @param db - Client (carry-over validation writes) / クライアント
 * @param snapshot - The start-of-run snapshot / スナップショット
 * @param now - The run's clock / 現在時刻
 * @returns The plan / 計画
 */
export async function buildOrganizePlan(
  db: PrismaInstance,
  snapshot: OrganizeSnapshot,
  now: Date,
): Promise<OrganizePlan> {
  const features = new Map(snapshot.notes.map((n) => [n.id, noteFeatures(n)]));
  const cache = new SimilarityCache(buildSimilarityModel([...features.values()]));
  const feat = (id: string) => features.get(id) as OrganizeFeatures;
  const carry = await validateCarryovers(
    db,
    snapshot,
    (seedId, noteId) => cache.sim(feat(seedId), feat(noteId)),
    now,
  );
  const failCount = (id: string) => carry.failCounts.get(id) ?? 0;
  const continuing = new Set(carry.continuations.map((c) => c.noteId));

  const folders: ClassifyFolder[] = snapshot.folders.map((f) => ({
    id: f.id,
    members: snapshot.notes.filter((n) => n.folderId === f.id).map((n) => feat(n.id)),
  }));
  const unclassified: ClassifyNote[] = [];
  const organized: (ClassifyNote & { folderId: number })[] = [];
  for (const note of snapshot.notes) {
    const kind = targetKind(note, snapshot);
    if (!kind || carry.held.has(note.id) || continuing.has(note.id)) continue;
    const item = {
      features: feat(note.id),
      createdAt: new Date(note.createdAt).getTime(),
      hasHistory: failCount(note.id) >= 1,
    };
    if (kind === 'unclassified') unclassified.push(item);
    else organized.push({ ...item, folderId: note.folderId as number });
  }
  const classification = classifyTargets({ folders, unclassified, organized }, cache);

  const all: PlanItem[] = [];
  let rank = 0;
  const notes = new Map(snapshot.notes.map((n) => [n.id, n]));
  const createdAt = (id: string) => new Date((notes.get(id) as SnapshotNote).createdAt).getTime();
  const continuations = [...carry.continuations].sort(
    (a, b) =>
      a.runId - b.runId ||
      (a.seedNoteId < b.seedNoteId ? -1 : a.seedNoteId > b.seedNoteId ? 1 : 0) ||
      cache.sim(feat(b.seedNoteId), feat(b.noteId)) -
        cache.sim(feat(a.seedNoteId), feat(a.noteId)) ||
      createdAt(a.noteId) - createdAt(b.noteId) ||
      (a.noteId < b.noteId ? -1 : 1),
  );
  for (const c of continuations) {
    all.push({
      kind: 'move',
      noteId: c.noteId,
      folderId: c.folderId,
      folderCreated: true,
      failCount: failCount(c.noteId),
      rank: rank++,
    });
  }
  for (const a of classification.assignments) {
    all.push({
      kind: 'move',
      noteId: a.noteId,
      folderId: a.folderId,
      folderCreated: false,
      failCount: failCount(a.noteId),
      rank: rank++,
    });
  }
  const groups = classification.groups.slice(0, MAX_NEW_FOLDERS_PER_RUN).map((g) => g.notes);
  const folderCapped = classification.groups
    .slice(MAX_NEW_FOLDERS_PER_RUN)
    .flatMap((g) => g.notes.map((n) => n.features.id));
  groups.forEach((group, groupIndex) => {
    const seedFails = failCount(group[0].features.id);
    all.push({ kind: 'group', groupIndex, failCount: seedFails, rank: rank++ });
    // A group started in the first half writes its history-free notes there;
    // its notes with a history wait for the second half, to the same folder.
    if (seedFails > 0) return;
    for (const member of group.slice(1)) {
      if (!member.hasHistory) continue;
      all.push({
        kind: 'move',
        noteId: member.features.id,
        folderId: -1,
        folderCreated: true,
        failCount: failCount(member.features.id),
        rank: rank++,
        groupIndex,
      });
    }
  });
  const first = all.filter((i) => i.failCount === 0);
  const second = all
    .filter((i) => i.failCount > 0)
    .sort((a, b) => a.failCount - b.failCount || a.rank - b.rank);
  return {
    notes,
    groups,
    first,
    second,
    folderCapped,
    held: [...carry.held],
    features,
    folders,
    cache,
  };
}
