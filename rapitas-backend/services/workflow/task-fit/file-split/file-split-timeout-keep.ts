/**
 * ファイル件数の質問を、時間切れで分割せず続行する場合の適格条件と保存処理。
 */
import { createHash } from 'node:crypto';
import type { prisma } from '../../../../config/database';
import { ConflictError } from '../../../../middleware/error-handler';
import { sanitizeMarkdownContent } from '../../../../utils/common/mojibake-detector';
import { readQuestionMetadata } from '../../question-kind-resolver';
import type { ParsedQuestionBlock } from '../../question-options-parser';
import { FILE_SPLIT_CAUSES } from './file-split-causes';

// 質問生成側の ID。分類時にファイル保存モジュールまで読み込まない。
const FILE_SPLIT_QUESTION_ID = 'file_split';

export interface FileSplitPause {
  id: number;
  cause: string;
  fromStatus: string | null;
  metadata: string;
}

export interface ObservedQuestionVersion {
  pauseTransitionId: number;
  content: string;
  updatedAt: Date;
}

/** 内部の見回りが専用ルートへ渡す、観測した更新時刻と採用の注記。 */
export interface TimeoutFileSplitKeep {
  updatedAt: Date;
  note: string;
  timeoutMs: number;
}

// 通知と回答確定は、同じ順序で最新の停止を照合する。
type QuestionTransaction = Pick<
  typeof prisma,
  'workflowTransition' | 'workflowFile' | 'workflowFileVersion'
>;

export function isFileSplitQuestion(block: ParsedQuestionBlock, pause?: FileSplitPause): boolean {
  return (
    pause?.cause === FILE_SPLIT_CAUSES.question ||
    block.questions.some((question) => question.id === FILE_SPLIT_QUESTION_ID)
  );
}

export function isEligibleFileSplitKeep(
  block: ParsedQuestionBlock,
  pause?: FileSplitPause,
): boolean {
  if (pause?.cause !== FILE_SPLIT_CAUSES.question || block.questions.length !== 1) return false;
  const meta = readQuestionMetadata(pause.metadata);
  const fileSplit = readQuestionMetadata(meta.fileSplit);
  const previous =
    fileSplit.stage === 'plan'
      ? 'plan_created'
      : fileSplit.stage === 'research'
        ? 'research_done'
        : null;
  if (!previous || meta.previousStatus !== previous || pause.fromStatus !== previous) return false;

  const [question] = block.questions;
  if (
    question.id !== FILE_SPLIT_QUESTION_ID ||
    question.recommended !== 'keep' ||
    question.freeTextRequired ||
    !question.recommendedReason.trim() ||
    new Set(question.options.map((option) => option.key)).size !== question.options.length
  )
    return false;

  const keep = question.options.find((option) => option.key === 'keep');
  return Boolean(
    keep &&
    !keep.requiresOperatorAction &&
    !keep.mutatesGate &&
    !keep.planRevision &&
    (keep.planImpact === undefined || keep.planImpact === 'none'),
  );
}

export function readLatestTimeoutPause(tx: QuestionTransaction, taskId: number) {
  return tx.workflowTransition.findFirst({
    where: { taskId, toStatus: 'awaiting_question' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true },
  });
}

export function observedQuestionWhere(taskId: number, version: ObservedQuestionVersion) {
  return { taskId, fileType: 'question', content: version.content, updatedAt: version.updatedAt };
}

/** 同じ質問を上書きできた場合だけ、元の本文を履歴に保存する。 */
export async function persistTimeoutFileSplitAnswer(
  tx: QuestionTransaction,
  taskId: number,
  version: ObservedQuestionVersion,
  answer: string,
  note: string,
): Promise<void> {
  const where = observedQuestionWhere(taskId, version);
  const original = await tx.workflowFile.findFirst({
    where,
    select: { taskId: true, fileType: true, content: true, sha256: true, sizeBytes: true },
  });
  if (!original) throw questionChanged();
  const { content } = sanitizeMarkdownContent(`${version.content}${note}\n\n## 回答\n${answer}`);
  const written = await tx.workflowFile.updateMany({
    where,
    data: {
      content,
      sha256: createHash('sha256').update(content).digest('hex'),
      sizeBytes: Buffer.byteLength(content, 'utf-8'),
    },
  });
  if (written.count !== 1) throw questionChanged();
  await tx.workflowFileVersion.create({ data: original });
}

export function questionChanged(): ConflictError {
  return new ConflictError('この質問は既に別の質問に置き換わっています', 'question_outdated');
}
