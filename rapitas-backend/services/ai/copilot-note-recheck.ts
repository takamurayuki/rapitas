/**
 * CopilotNoteRecheck
 *
 * The last look at the chosen notes before the model call (nav78 design §2.3
 * steps 6–7): run the lazy re-reads (copilot-note-recheck-reads.ts) and cut
 * the excerpts from the re-read body. The NOTE-DATA block and the references
 * are built only from the notes that passed there.
 *
 * Not responsible for choosing the candidates — see copilot-note-memory.ts.
 */
import { randomUUID } from 'crypto';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import {
  describePlacement,
  emptyLookup,
  type PlacementLookup,
} from '../notes/placement/describe-placement';
import { MIN_EXCERPT_CHARS } from './copilot-note-memory-config';
import { buildNoteContext, cutExcerpt, type NoteContextEntry } from './copilot-note-context';
import { lazyRecheck, type Checked } from './copilot-note-recheck-reads';
import type {
  NoteMemoryDeps,
  NoteMemoryPlan,
  NoteMemorySelection,
  NoteReference,
} from './copilot-note-memory';

const log = createLogger('copilot-note-memory');

/** Step 7 and the block's headings: excerpts within the budget, placement names. */
function toEntries(
  chosen: Checked[],
  plan: NoteMemoryPlan,
  lookup: PlacementLookup,
): Array<{ entry: NoteContextEntry; reference: NoteReference }> {
  const out: Array<{ entry: NoteContextEntry; reference: NoteReference }> = [];
  let remaining = plan.limits.maxTotalChars;
  for (const { row, queryCodes } of chosen) {
    // A fragment this short means nothing on its own; stop rather than send it.
    if (remaining < MIN_EXCERPT_CHARS) break;
    const excerpt = cutExcerpt(
      row.content,
      queryCodes,
      Math.min(plan.limits.maxExcerptChars, remaining),
    );
    remaining -= Array.from(excerpt).length;
    const placement = describePlacement(row, lookup);
    const placementName =
      (placement.kind === 'theme'
        ? placement.themeName
        : placement.kind === 'category'
          ? placement.categoryName
          : placement.kind === 'folder'
            ? placement.folderName
            : null) ?? '未分類';
    out.push({
      entry: { title: row.title, placementName, updatedAt: row.updatedAt, excerpt },
      reference: { noteId: row.id, title: row.title, updatedAt: row.updatedAt.toISOString() },
    });
  }
  return out;
}

/**
 * Steps 6–7, run immediately before the model call: re-read and re-check the
 * planned candidates and build the block and references from what passed.
 *
 * @param plan - planNoteMemory's result / 候補の計画
 * @param deps - Test injections / テスト用の差し替え
 * @returns The block, the references and the time taken / 区画・出典・所要時間
 */
export async function finalizeNoteMemory(
  plan: NoteMemoryPlan,
  deps: NoteMemoryDeps = {},
): Promise<NoteMemorySelection> {
  const started = performance.now();
  const db = deps.db ?? prisma;
  let chosen: Checked[] = [];
  let lookup = emptyLookup();
  let reads = 0;
  if (plan.candidates.length > 0) {
    ({ chosen, lookup, reads } = await lazyRecheck(db, plan, plan.taskThemeId, deps));
  }
  const pairs = toEntries(chosen, plan, lookup);
  const elapsedMs = plan.planMs + (performance.now() - started);
  log.info(
    {
      ms: Math.round(elapsedMs * 10) / 10,
      indexReady: plan.index !== null,
      taskCandidates: plan.taskCount,
      keywordCandidates: plan.keywordCount,
      recheckReads: reads,
      passed: pairs.length,
    },
    '[note-memory] selected',
  );
  const nonce = randomUUID();
  const entries = pairs.map((p) => p.entry);
  return {
    block: entries.length > 0 ? buildNoteContext(entries, nonce) : '',
    references: pairs.map((p) => p.reference),
    entries,
    nonce,
    elapsedMs,
    indexReady: plan.index !== null,
  };
}

/**
 * The same selection with only its first `count` notes: whole sections and
 * their references dropped together from the tail (used to fit an input
 * ceiling, §2.4 / §2.5 — a cut section must not stay in the references).
 *
 * @param selection - The finalized selection / 確定した選択
 * @param count - Notes to keep / 残す件数
 * @returns The trimmed selection / 末尾を落とした選択
 */
export function keepFirstNotes(selection: NoteMemorySelection, count: number): NoteMemorySelection {
  if (count >= selection.entries.length) return selection;
  const entries = selection.entries.slice(0, Math.max(0, count));
  return {
    ...selection,
    entries,
    references: selection.references.slice(0, entries.length),
    block: entries.length > 0 ? buildNoteContext(entries, selection.nonce) : '',
  };
}
