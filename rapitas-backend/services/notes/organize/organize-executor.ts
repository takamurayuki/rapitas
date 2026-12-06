/**
 * OrganizeExecutor
 *
 * Writes one folder-organizer plan (nav78 §3.5 進め方2・失敗の扱い), item by item:
 *
 * - The move budget counts successful moves only (MOVE_CAP); a skip or a
 *   failure does not use it. Once spent, the rest is `move_cap`.
 * - Moves with a failure history are tried at most RETRY_CAP times per run.
 * - A group is started only with at least MIN_GROUP_SIZE of the budget left:
 *   name → create the folder → seed → the rest in group order. A seed that is
 *   skipped or fails stops the group (`seed_failed`). A started group cut by
 *   the budget (or by an abort) leaves its remainder as carry-over rows bound
 *   for the same folder.
 * - A name the workspace already has (409) is never taken as "the same line":
 *   each note is re-checked against that folder under the θ / δ rule.
 * - ABORT_AFTER_CONSECUTIVE_FAILURES throws in a row among history-free moves
 *   stop the writes (`aborted`); what was written stays.
 * - An exception escaping one item (e.g. the 409 re-check's read) fails that
 *   item's notes only; the run goes on and its record is still finished.
 * - A new folder the run-end settlement removed (fewer than MIN_GROUP_SIZE
 *   notes stayed in it) takes its notes back out of `moved` (revertMoves).
 *
 * Every note gets at most one outcome per run: moved, skipped, failed, or one
 * carry-over reason (the first it hits).
 *
 * Not responsible for planning or the run record — see organize-plan, organize-run.
 */
import type { PrismaInstance } from '../note-record';
import { NoteFolderError, createNoteFolder } from '../folders/note-folders';
import {
  ABORT_AFTER_CONSECUTIVE_FAILURES,
  MIN_GROUP_SIZE,
  MOVE_CAP,
  RETRY_CAP,
  type OrganizeDeferredReason,
} from './organize-config';
import { pickFolder } from './classify';
import {
  dropCarryover,
  recordFailure,
  writeMove,
  writeSplitRemainder,
  type SnapshotNote,
} from './store';
import type { FolderNamer } from './organize-naming';
import type { OrganizePlan, PlanItem, PlannedMove } from './organize-plan';

/** One moved note, as the manual response lists it. */
export interface MovedNote {
  noteId: string;
  title: string;
  folderName: string;
}

type Outcome = 'moved' | 'skipped' | 'failed' | 'deferred';

interface GroupState {
  /** Where each of the group's notes goes, once the group is started. */
  dest: Map<string, { folderId: number; created: boolean }>;
  /** The reason for notes with no destination. */
  reason?: OrganizeDeferredReason;
  folderId?: number;
}

interface Carry {
  folderId: number;
  seedNoteId: string;
}

/** Executes one plan; read the counters after `run()`. */
export class OrganizeExecutor {
  readonly moved: MovedNote[] = [];
  readonly createdFolders: { id: number; name: string }[] = [];
  readonly deferred = new Map<string, OrganizeDeferredReason>();
  readonly errorKinds = new Map<string, number>();
  skippedCount = 0;
  failedCount = 0;
  aborted = false;
  /** Something outside any item threw; the run is recorded as failed. */
  crashed = false;
  private readonly done = new Set<string>();
  private readonly carries = new Map<string, Carry>();
  private readonly groupStates: GroupState[];
  private readonly folderNames: Map<number, string>;
  private budgetUsed = 0;
  private retriesTried = 0;
  private consecutiveFailures = 0;

  constructor(
    private readonly db: PrismaInstance,
    private readonly workspaceId: number | null,
    private readonly plan: OrganizePlan,
    private readonly runId: number,
    private readonly now: Date,
    private readonly nameFolder: FolderNamer,
    folderNames: { id: number; name: string }[],
  ) {
    this.groupStates = plan.groups.map(() => ({ dest: new Map() }));
    this.folderNames = new Map(folderNames.map((f) => [f.id, f.name]));
    for (const id of plan.held) this.deferred.set(id, 'failure_held');
    for (const id of plan.folderCapped) this.deferred.set(id, 'folder_cap');
  }

  /** Write the first half, then the second. */
  async run(): Promise<void> {
    for (const item of [...this.plan.first, ...this.plan.second]) await this.runSafely(item);
    await this.writeCarries();
  }

  /**
   * One item, with anything it throws kept to its own notes (review stage2-A
   * must-fix 5): a group's unwritten notes take its reason (name_conflict
   * after a 409), a lone move counts as failed.
   */
  private async runSafely(item: PlanItem): Promise<void> {
    try {
      await this.runItem(item);
    } catch (error) {
      this.count(`group_failed:${this.noteKind(error)}`);
      if (item.kind === 'group') {
        const state = this.groupStates[item.groupIndex];
        state.reason = state.reason ?? 'naming_failed';
        for (const n of this.plan.groups[item.groupIndex]) this.defer(n.features.id, state.reason);
      } else if (!this.done.has(item.noteId) && !this.deferred.has(item.noteId)) {
        this.done.add(item.noteId);
        this.failedCount += 1;
      }
    }
  }

  /**
   * Stop after something outside any item threw: every note not yet written
   * or counted is `aborted`, and the run is recorded as failed.
   *
   * @param error - What was thrown / 例外
   */
  abortRest(error: unknown): void {
    this.crashed = true;
    this.count(`run_failed:${this.noteKind(error)}`);
    for (const item of [...this.plan.first, ...this.plan.second]) {
      const ids =
        item.kind === 'group'
          ? this.plan.groups[item.groupIndex].map((n) => n.features.id)
          : [item.noteId];
      for (const id of ids) this.defer(id, 'aborted');
    }
  }

  /**
   * Take back the moves into a new folder the settlement removed (§3.5
   * 冪等性: a new folder stays only with MIN_GROUP_SIZE notes really in it).
   * The notes went back to 未分類, so they are no longer moves; each is
   * counted under one carry-over reason.
   *
   * NOTE: the reason is the first carry-over reason among the group's other
   * notes in group order (the reason the group could not fill the folder:
   * aborted, move_cap, retry_cap…); when those were all skipped or failed it
   * is seed_failed — the group could not continue past its seed, its notes
   * are re-evaluated next run, and no carry-over row is written.
   *
   * @param folderId - The removed folder / 消したフォルダ
   * @param noteIds - Its notes put back in 未分類 / 未分類へ戻したノート
   */
  revertMoves(folderId: number, noteIds: string[]): void {
    const index = this.groupStates.findIndex((g) => g.folderId === folderId);
    const others = index < 0 ? [] : this.plan.groups[index].map((n) => n.features.id);
    const reason =
      others.map((id) => this.deferred.get(id)).find((r) => r !== undefined) ?? 'seed_failed';
    const back = new Set(noteIds);
    for (let i = this.moved.length - 1; i >= 0; i -= 1) {
      if (back.has(this.moved[i].noteId)) this.moved.splice(i, 1);
    }
    for (const id of noteIds) this.deferred.set(id, reason);
  }

  private noteKind(error: unknown): string {
    return error instanceof Error ? error.name || 'Error' : 'unknown';
  }

  private count(kind: string): void {
    this.errorKinds.set(kind, (this.errorKinds.get(kind) ?? 0) + 1);
  }

  private defer(noteId: string, reason: OrganizeDeferredReason, carry?: Carry): void {
    if (this.done.has(noteId) || this.deferred.has(noteId)) return;
    this.deferred.set(noteId, reason);
    if (carry && (reason === 'move_cap' || reason === 'aborted')) this.carries.set(noteId, carry);
  }

  private async runItem(item: PlanItem): Promise<void> {
    if (item.kind === 'group') return this.runGroup(item.groupIndex);
    if (item.groupIndex === undefined) {
      await this.write(item.noteId, item.folderId, item.folderCreated, item.failCount > 0);
      return;
    }
    await this.runGroupMember(item);
  }

  /** A member with a failure history of a group this run started (or tried to). */
  private async runGroupMember(item: PlannedMove): Promise<void> {
    const state = this.groupStates[item.groupIndex as number];
    const dest = state.dest.get(item.noteId);
    if (!dest) return this.defer(item.noteId, state.reason ?? 'move_cap');
    const seed = this.plan.groups[item.groupIndex as number][0].features.id;
    const carry = dest.created ? { folderId: dest.folderId, seedNoteId: seed } : undefined;
    await this.write(item.noteId, dest.folderId, dest.created, true, { carry });
  }

  /**
   * Write one move under the budget, retry and abort rules.
   *
   * @returns What happened to the note / 結果
   */
  private async write(
    noteId: string,
    folderId: number,
    folderCreated: boolean,
    history: boolean,
    opts: { seed?: boolean; carry?: Carry } = {},
  ): Promise<Outcome> {
    if (this.done.has(noteId) || this.deferred.has(noteId)) return 'deferred';
    if (this.aborted) return (this.defer(noteId, 'aborted', opts.carry), 'deferred');
    if (this.budgetUsed >= MOVE_CAP)
      return (this.defer(noteId, 'move_cap', opts.carry), 'deferred');
    if (history) {
      if (this.retriesTried >= RETRY_CAP) return (this.defer(noteId, 'retry_cap'), 'deferred');
      this.retriesTried += 1;
    }
    const note = this.plan.notes.get(noteId);
    if (!note) return (this.defer(noteId, 'aborted'), 'deferred');
    let result: 'moved' | 'skipped';
    try {
      result = await writeMove(this.db, this.workspaceId, {
        note,
        toFolderId: folderId,
        folderCreated,
        runId: this.runId,
        now: this.now,
      });
    } catch (error) {
      this.done.add(noteId);
      this.failedCount += 1;
      this.count(`move_failed:${this.noteKind(error)}`);
      await recordFailure(this.db, this.workspaceId, note, this.runId, this.now);
      if (!history) {
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures >= ABORT_AFTER_CONSECUTIVE_FAILURES) this.aborted = true;
      }
      return 'failed';
    }
    this.done.add(noteId);
    if (result === 'skipped') {
      this.skippedCount += 1;
      // A skipped seed keeps (and raises) its history so the next run seeds
      // from someone else first; any other skip just drops the row (§3.5).
      if (opts.seed) await recordFailure(this.db, this.workspaceId, note, this.runId, this.now);
      else await dropCarryover(this.db, noteId);
      return 'skipped';
    }
    this.budgetUsed += 1;
    if (!history) this.consecutiveFailures = 0;
    this.moved.push({
      noteId,
      title: note.title,
      folderName: this.folderNames.get(folderId) ?? '',
    });
    return 'moved';
  }

  private deferAll(ids: string[], reason: OrganizeDeferredReason, state: GroupState): void {
    state.reason = reason;
    for (const id of ids) this.defer(id, reason);
  }

  private async runGroup(index: number): Promise<void> {
    const group = this.plan.groups[index];
    const state = this.groupStates[index];
    const ids = group.map((n) => n.features.id);
    const seedHistory = group[0].hasHistory;
    if (this.aborted) return this.deferAll(ids, 'aborted', state);
    if (MOVE_CAP - this.budgetUsed < MIN_GROUP_SIZE) return this.deferAll(ids, 'move_cap', state);
    if (seedHistory && this.retriesTried >= RETRY_CAP)
      return this.deferAll(ids, 'retry_cap', state);
    let name: string;
    try {
      name = await this.nameFolder({
        notes: group
          .map((n) => this.plan.notes.get(n.features.id))
          .filter((n): n is SnapshotNote => n !== undefined),
        avoid: [...this.folderNames.values()],
      });
    } catch (error) {
      this.count(`naming_failed:${this.noteKind(error)}`);
      return this.deferAll(ids, 'naming_failed', state);
    }
    let folder: { id: number; name: string };
    try {
      const created = await createNoteFolder(this.db, { name });
      folder = { id: created.id, name: created.name };
    } catch (error) {
      if (error instanceof NoteFolderError && error.code === 'folder_name_taken') {
        return this.runNameConflict(index, name);
      }
      this.count(`folder_create_failed:${this.noteKind(error)}`);
      return this.deferAll(ids, 'naming_failed', state);
    }
    this.createdFolders.push(folder);
    this.folderNames.set(folder.id, folder.name);
    state.folderId = folder.id;
    for (const id of ids) state.dest.set(id, { folderId: folder.id, created: true });
    const seed = ids[0];
    const seedOutcome = await this.write(seed, folder.id, true, seedHistory, { seed: true });
    if (seedOutcome !== 'moved') {
      state.dest.clear();
      return this.deferAll(ids.slice(1), 'seed_failed', state);
    }
    const carry = { folderId: folder.id, seedNoteId: seed };
    for (const member of group.slice(1)) {
      // Members with a history are their own second-half items (organize-plan).
      if (member.hasHistory) continue;
      await this.write(member.features.id, folder.id, true, false, { carry });
    }
  }

  /**
   * The generated name is taken (§3.3 同名の扱い): only the notes that meet the
   * θ / δ rule for that existing folder go in, as ordinary assignments.
   */
  private async runNameConflict(index: number, name: string) {
    const group = this.plan.groups[index];
    const state = this.groupStates[index];
    state.reason = 'name_conflict';
    const existing = (await this.db.noteFolder.findFirst({
      where: { workspaceId: this.workspaceId, name },
      select: { id: true, name: true },
    })) as { id: number; name: string } | null;
    for (const member of group) {
      const id = member.features.id;
      const fits =
        existing !== null &&
        pickFolder(member.features, this.plan.folders, this.plan.cache)?.folderId === existing.id;
      if (!existing || !fits) {
        this.defer(id, 'name_conflict');
        continue;
      }
      this.folderNames.set(existing.id, existing.name);
      state.dest.set(id, { folderId: existing.id, created: false });
      if (member.hasHistory) continue;
      await this.write(id, existing.id, false, false);
    }
  }

  /** Write the remainders of started groups as carry-over rows (§3.5 書く時 (a)). */
  private async writeCarries(): Promise<void> {
    const byGroup = new Map<string, { carry: Carry; ids: string[] }>();
    for (const [noteId, carry] of this.carries) {
      const key = `${carry.folderId}:${carry.seedNoteId}`;
      const entry = byGroup.get(key) ?? { carry, ids: [] };
      entry.ids.push(noteId);
      byGroup.set(key, entry);
    }
    for (const { carry, ids } of byGroup.values()) {
      const lost = await writeSplitRemainder(
        this.db,
        this.workspaceId,
        ids,
        carry.folderId,
        carry.seedNoteId,
        this.runId,
      );
      if (lost > 0) this.errorKinds.set('carryover_write_failed', lost);
    }
  }
}
