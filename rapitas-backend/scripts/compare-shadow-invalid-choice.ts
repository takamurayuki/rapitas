#!/usr/bin/env bun
/**
 * compare-shadow-invalid-choice.ts
 *
 * Drafts again, with the current instruction and reader, every judged shadow
 * draft that was escalated as `invalid_choice`, from the same question text, and
 * prints how many are still unreadable. Writes nothing to the DB (the evidence
 * search leaves no recall record) and calls the model at most once per draft.
 * Free-text rows are left out. The before/after difference also contains model
 * variation and knowledge / lesson updates made since the original draft.
 *
 * Usage: bun scripts/compare-shadow-invalid-choice.ts [--dry-run]
 * Exit code 1 when a draft could not be compared or a row could not be read.
 *
 * NOTE: With dev.js the live DB is SQLite — run with its URL and the same
 * RAPITAS_AUX_AI / RAPITAS_ENABLE_LOCAL_LLM as the running backend, e.g.:
 *   RAPITAS_DB_PROVIDER=sqlite DATABASE_URL="file:<repo>/rapitas-desktop/.data/rapitas-dev.db" \
 *     bun scripts/compare-shadow-invalid-choice.ts --dry-run
 */
import {
  answerQuestionWithEvidence,
  type AnswerChooser,
} from '../services/assistant/evidence/answer-question';
import type { LessonsReader } from '../services/assistant/lessons-source';
import { sha256 } from '../services/supervision/shadow/shadow-draft';
import { readShadowRows } from '../services/supervision/shadow/shadow-records';
import {
  SHADOW_BODY_MAX_CHARS,
  type ShadowDb,
  type ShadowRow,
  type ShadowVariantName,
} from '../services/supervision/shadow/shadow-types';

/** The read-only slice of the Prisma client the comparison uses. */
export interface CompareDb {
  assistantAction: ShadowDb['assistantAction'];
  task: { findUnique(args: unknown): Promise<{ themeId: number | null } | null> };
  workflowTransition: {
    findUnique(args: unknown): Promise<{ taskId: number; createdAt: Date } | null>;
  };
  workflowFileVersion: { findMany(args: unknown): Promise<{ content: string }[]> };
  workflowFile: { findFirst(args: unknown): Promise<{ content: string } | null> };
}

export interface CompareOptions {
  /** Count the targets only; no model and no evidence search. */
  dryRun: boolean;
  chooser?: AnswerChooser;
  lessonsReader?: LessonsReader;
}

interface BeforeAfter {
  before: number;
  after: number;
}

export interface CompareResult extends BeforeAfter {
  dryRun: boolean;
  /** Rows and drafts to compare; both, since "41" may count either. */
  targetRows: number;
  targetDrafts: number;
  answered: number;
  /** Drafts without a comparable result, by reason. */
  notCompared: Record<string, number>;
  skipped: Record<string, number>;
  /** Why the drafts in `after` are still unreadable. */
  byKind: Record<string, number>;
  byVariant: Record<ShadowVariantName, BeforeAfter>;
  unreadableRows: number;
}

const count = (into: Record<string, number>, key: string, n = 1) => {
  into[key] = (into[key] ?? 0) + n;
};

type Source = { missing: string } | { content: string; themeId: number | null; asOf: Date };

/** The question text, scope and pause time a row was drafted from, or why they are gone. */
async function readSource(db: CompareDb, row: ShadowRow): Promise<Source> {
  const { taskId } = row;
  const pause = await db.workflowTransition.findUnique({
    where: { id: row.pauseTransitionId },
    select: { taskId: true, createdAt: true },
  });
  if (!pause || pause.taskId !== taskId) return { missing: 'pause_not_found' };
  const task = await db.task.findUnique({ where: { id: taskId }, select: { themeId: true } });
  if (!task) return { missing: 'task_not_found' };
  const versions = await db.workflowFileVersion.findMany({
    where: { taskId, fileType: 'question' },
    select: { content: true },
  });
  const current = await db.workflowFile.findFirst({
    where: { taskId, fileType: 'question' },
    select: { content: true },
  });
  const content = [...versions, ...(current ? [current] : [])]
    .map((v) => v.content)
    .find((c) => sha256(c) === row.questionSha256);
  if (content === undefined) return { missing: 'question_not_found' };
  return { content, themeId: task.themeId, asOf: pause.createdAt };
}

/**
 * Compare every judged `invalid_choice` draft with a fresh one of the same question.
 *
 * @param db - Prisma client slice, read only. / 読み取り専用のクライアント
 * @param opts - Dry run and test replacements. / 実行オプションと差し替え
 * @returns Counts before and after. / 前後の件数
 * @throws When the shadow rows themselves cannot be read. / 行の一覧を読めない場合
 */
export async function runComparison(db: CompareDb, opts: CompareOptions): Promise<CompareResult> {
  const { stored, unreadable } = await readShadowRows(db);
  const result: CompareResult = {
    dryRun: opts.dryRun,
    targetRows: 0,
    targetDrafts: 0,
    before: 0,
    after: 0,
    answered: 0,
    notCompared: {},
    skipped: {},
    byKind: {},
    byVariant: {
      withKnowledge: { before: 0, after: 0 },
      withoutKnowledge: { before: 0, after: 0 },
    },
    unreadableRows: unreadable,
  };
  for (const { row } of stored) {
    if (row.state !== 'judged' || !row.variants) continue;
    const names = (['withKnowledge', 'withoutKnowledge'] as const).filter(
      (name) => row.variants?.[name]?.reason === 'invalid_choice',
    );
    if (names.length === 0) continue;
    if (row.freeText) {
      count(result.skipped, 'free_text', names.length);
      continue;
    }
    result.targetRows += 1;
    result.targetDrafts += names.length;
    if (opts.dryRun) continue;

    const source = await readSource(db, row).catch((): Source => ({ missing: 'read_failed' }));
    if ('missing' in source) {
      count(result.notCompared, source.missing, names.length);
      continue;
    }
    for (const name of names) {
      const answer = await answerQuestionWithEvidence({
        questionMarkdown: source.content,
        taskId: row.taskId,
        themeId: source.themeId,
        useKnowledge: name === 'withKnowledge',
        asOf: source.asOf,
        bodyMaxChars: SHADOW_BODY_MAX_CHARS,
        recordEvidence: false,
        chooser: opts.chooser,
        lessonsReader: opts.lessonsReader,
      }).catch(() => null);
      const stillInvalid = answer?.reason === 'invalid_choice';
      if (!answer || (answer.outcome !== 'answered' && !stillInvalid)) {
        count(result.notCompared, answer?.reason ?? 'draft_failed');
        continue;
      }
      result.before += 1;
      result.byVariant[name].before += 1;
      if (!stillInvalid) {
        result.answered += 1;
        continue;
      }
      result.after += 1;
      result.byVariant[name].after += 1;
      count(result.byKind, answer.invalidChoice?.kind ?? 'unknown');
    }
  }
  return result;
}

/**
 * A run with anything left uncompared is not a success; excluded free-text rows are not.
 *
 * @param result - The run. / 実行結果
 * @returns Process exit code. / 終了コード
 */
export function exitCodeOf(result: CompareResult): number {
  const left = result.dryRun ? 0 : result.targetDrafts - result.before;
  return left !== 0 || result.unreadableRows > 0 ? 1 : 0;
}

async function main(): Promise<number> {
  // Imported lazily, like the other scripts, so the client is named only for a real run.
  const { prisma } = await import('../config/database');
  const result = await runComparison(prisma as unknown as CompareDb, {
    dryRun: process.argv.includes('--dry-run'),
  });
  console.log(JSON.stringify(result, null, 2));
  return exitCodeOf(result);
}

if (import.meta.main) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('[compare-shadow-invalid-choice] failed:', err);
      process.exit(1);
    });
}
