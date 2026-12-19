/**
 * verifier-api-diff-section
 *
 * Builds the diff body appended to the instruction of an API-type verifier, which
 * has no tools to read the worktree itself (task 2071). CLI verifiers do not use it.
 */
import { existsSync } from 'node:fs';
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import type { RoleTransition } from './workflow-types';

const log = createLogger('verifier-api-diff-section');

const MAX_DIFF_CHARS = 50000;

const TEXTS = {
  ja: {
    header:
      '# 差分の本文\n\nあなたはコマンドを実行できません。`git diff` の代わりに、この本文で判定してください。',
    failed:
      '# 差分の本文\n\n差分の本文を取得できませんでした。本文を見ていない変更は未確認として扱ってください。',
  },
  en: {
    header:
      '# Diff body\n\nYou cannot run commands. Judge from this body instead of running `git diff`.',
    failed:
      '# Diff body\n\nThe diff body could not be read. Treat every change you have not seen as unverified.',
  },
} as const;

/**
 * Diff body section for an API-type verifier.
 *
 * @param taskId - Task whose worktree is diffed / 対象タスクID
 * @param role - Executing role; only the verifier roles get a body / 実行中のロール
 * @param language - Output language / 出力言語
 * @returns Section starting with a blank line, a failure note, or '' when there is nothing to add / 追記する節（無ければ空文字）
 */
export async function buildApiVerifierDiffSection(
  taskId: number,
  role: RoleTransition['role'],
  language: 'ja' | 'en',
): Promise<string> {
  if (role !== 'verifier' && role !== 'auto_verifier') return '';
  const texts = TEXTS[language];
  try {
    // NOTE: Same session choice as buildVerifierContext, so list and body match.
    const session = await prisma.agentSession.findFirst({
      where: { config: { taskId }, worktreePath: { not: null } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { worktreePath: true },
    });
    if (!session?.worktreePath || !existsSync(session.worktreePath)) return '';
    // NOTE: Loaded lazily: tests that mock these modules expose only some exports.
    const { resolvePreferredBaseBranch } = await import('../task/task-resolver');
    const { getDiff } = await import('../agents/orchestrator/git-operations/core/diff-structured');
    const baseBranch = await resolvePreferredBaseBranch(taskId);
    // strict: an unreadable diff must be reported, not read as "no changes".
    const records = await getDiff(session.worktreePath, undefined, baseBranch, { strict: true });
    if (records.length === 0) return '';
    const patches = records
      .map((r) => r.patch)
      .filter((p): p is string => !!p && p.trim().length > 0)
      .join('\n');
    const fallbackList = records
      .map((r) => `${r.status}\t${r.filename} (+${r.additions}/-${r.deletions})`)
      .join('\n');
    const diffText = (patches || fallbackList).substring(0, MAX_DIFF_CHARS);
    return `\n\n${texts.header}\n\n\`\`\`diff\n${diffText}\n\`\`\``;
  } catch (err) {
    log.warn({ err, taskId }, 'Could not read the diff body for the API verifier');
    return `\n\n${texts.failed}`;
  }
}
