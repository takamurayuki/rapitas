/**
 * OrganizeClassify
 *
 * The deterministic classification of the folder organizer (nav78 §3.3):
 * which target notes go to which existing folder, which stay, and which
 * groups of left-over notes become new folders. Pure — the caller supplies
 * the start-of-run snapshot; nothing here reads or writes.
 *
 * Folder contents are the start-of-run ones throughout: a folder created or
 * filled in this run is not re-evaluated in the same run (§3.3, §3.5 冪等性).
 *
 * Not responsible for the write order, the budgets or the writes — see
 * organize-plan and organize-run.
 */
import { MIN_GROUP_SIZE, ORGANIZE_MARGIN, ORGANIZE_THRESHOLD } from '../organize-config';
import { folderFit, type OrganizeFeatures, type SimilarityCache } from './organize-similarity';

/** A target note as the classifier needs it. */
export interface ClassifyNote {
  features: OrganizeFeatures;
  /** createdAt in ms, for the seed order. */
  createdAt: number;
  /** failCount ≥ 1 in the carry-over record (§3.5). */
  hasHistory: boolean;
}

/** A folder with its notes at the start of the run (any placement, any source). */
export interface ClassifyFolder {
  id: number;
  members: OrganizeFeatures[];
}

/** A move to a folder that already existed when the run started. */
export interface FolderAssignment {
  noteId: string;
  folderId: number;
  fit: number;
  hasHistory: boolean;
}

/** A group of left-over notes that becomes one new folder. */
export interface NewGroup {
  /** The seed first, then the rest in the §3.3 within-group order. */
  notes: ClassifyNote[];
  /** Position of the seed in the seed order, the tie-break between groups. */
  seedRank: number;
}

/** What classification decided. */
export interface Classification {
  /** By fit desc, then note id asc (§3.5 前半 (b)). */
  assignments: FolderAssignment[];
  /** By size desc, then seed order (§3.3 作る順). */
  groups: NewGroup[];
}

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The folder a note belongs in under the θ / δ rule, or null: the best fit
 * must reach θ and the runner-up must trail it by more than δ (a close call
 * leaves the note where it is — 誤分類より未分類).
 *
 * @param note - The note / ノート
 * @param folders - The folders at the start of the run / 実行開始時点のフォルダ
 * @param cache - The similarity memo / 一致度のメモ
 * @returns The folder id and its fit, or null / 行き先とその一致度（無ければ null）
 */
export function pickFolder(
  note: OrganizeFeatures,
  folders: ClassifyFolder[],
  cache: SimilarityCache,
): { folderId: number; fit: number } | null {
  const fits: { folderId: number; fit: number }[] = [];
  for (const folder of folders) {
    const fit = folderFit(
      note,
      folder.members.filter((m) => m.id !== note.id),
      cache,
    );
    if (fit !== null) fits.push({ folderId: folder.id, fit });
  }
  fits.sort((a, b) => b.fit - a.fit || a.folderId - b.folderId);
  const [first, second] = fits;
  if (!first || first.fit < ORGANIZE_THRESHOLD) return null;
  if (second && second.fit >= first.fit - ORGANIZE_MARGIN) return null;
  return first;
}

/**
 * Where a note the organizer placed earlier should go now, or null to stay:
 * it stays while its current folder still fits at θ or better (even if
 * another fits better), and moves only when another folder wins under the
 * θ / δ rule. It never goes back to 未分類 (§3.3).
 *
 * @param note - The note / ノート
 * @param currentFolderId - Where it is / 現在のフォルダ
 * @param folders - The folders at the start of the run / 実行開始時点のフォルダ
 * @param cache - The similarity memo / 一致度のメモ
 * @returns The new folder and fit, or null to stay / 移動先（残すなら null）
 */
export function reorganizeTarget(
  note: OrganizeFeatures,
  currentFolderId: number,
  folders: ClassifyFolder[],
  cache: SimilarityCache,
): { folderId: number; fit: number } | null {
  const current = folders.find((f) => f.id === currentFolderId);
  const currentFit = current
    ? folderFit(
        note,
        current.members.filter((m) => m.id !== note.id),
        cache,
      )
    : null;
  // NOTE: a note left alone in its folder has no fit there; it is treated as
  // below θ, so it moves only if another folder clearly wins.
  if (currentFit !== null && currentFit >= ORGANIZE_THRESHOLD) return null;
  const best = pickFolder(note, folders, cache);
  return best && best.folderId !== currentFolderId ? best : null;
}

/** Seed order: no failure history first, then createdAt, then id (§3.3 手順1). */
function seedOrder(a: ClassifyNote, b: ClassifyNote): number {
  if (a.hasHistory !== b.hasHistory) return a.hasHistory ? 1 : -1;
  return a.createdAt - b.createdAt || byId(a.features.id, b.features.id);
}

/**
 * Group left-over notes into new-folder groups (§3.3 まとまりの作り方): each
 * not-yet-grouped note in seed order becomes a seed and collects the
 * not-yet-grouped notes with sim(seed, m) ≥ θ — against the seed only, never
 * chained. A group under the floor is dropped and its notes stay available.
 *
 * @param leftovers - Unclassified notes no existing folder took / 既存フォルダに入らなかった未分類ノート
 * @param cache - The similarity memo / 一致度のメモ
 * @returns The groups, largest first / まとまり（大きい順）
 */
export function groupLeftovers(leftovers: ClassifyNote[], cache: SimilarityCache): NewGroup[] {
  const ordered = [...leftovers].sort(seedOrder);
  const grouped = new Set<string>();
  const groups: NewGroup[] = [];
  ordered.forEach((seed, seedRank) => {
    if (grouped.has(seed.features.id)) return;
    const collected = ordered.filter(
      (m) =>
        m !== seed &&
        !grouped.has(m.features.id) &&
        cache.sim(seed.features, m.features) >= ORGANIZE_THRESHOLD,
    );
    if (collected.length + 1 < MIN_GROUP_SIZE) return;
    // Within-group order: history-free by sim(seed, m) desc, createdAt, id;
    // then the ones with a failure history in the same order (§3.3).
    const within = (a: ClassifyNote, b: ClassifyNote) => {
      if (a.hasHistory !== b.hasHistory) return a.hasHistory ? 1 : -1;
      const sa = cache.sim(seed.features, a.features);
      const sb = cache.sim(seed.features, b.features);
      return sb - sa || a.createdAt - b.createdAt || byId(a.features.id, b.features.id);
    };
    const notes = [seed, ...collected.sort(within)];
    for (const n of notes) grouped.add(n.features.id);
    groups.push({ notes, seedRank });
  });
  return groups.sort((a, b) => b.notes.length - a.notes.length || a.seedRank - b.seedRank);
}

/**
 * Classify the run's target notes.
 *
 * @param input - Folders, unclassified targets, and organizer-placed targets / 入力
 * @param cache - The similarity memo / 一致度のメモ
 * @returns Assignments to existing folders and new groups / 既存フォルダへの割り当てと新しいまとまり
 */
export function classifyTargets(
  input: {
    folders: ClassifyFolder[];
    unclassified: ClassifyNote[];
    organized: (ClassifyNote & { folderId: number })[];
  },
  cache: SimilarityCache,
): Classification {
  const assignments: FolderAssignment[] = [];
  const leftovers: ClassifyNote[] = [];
  for (const note of input.unclassified) {
    const best = pickFolder(note.features, input.folders, cache);
    if (best) assignments.push({ noteId: note.features.id, ...best, hasHistory: note.hasHistory });
    else leftovers.push(note);
  }
  for (const note of input.organized) {
    const best = reorganizeTarget(note.features, note.folderId, input.folders, cache);
    if (best) assignments.push({ noteId: note.features.id, ...best, hasHistory: note.hasHistory });
  }
  assignments.sort((a, b) => b.fit - a.fit || byId(a.noteId, b.noteId));
  return { assignments, groups: groupLeftovers(leftovers, cache) };
}
