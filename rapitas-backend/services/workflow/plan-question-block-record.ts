/**
 * plan-question-block-record
 *
 * What a question-budget block keeps — the question that was about to be asked
 * and the implementation changes so far — and the section that hands it to the
 * resumed implementer. Not responsible for blocking (the guard does that).
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';

const log = createLogger('workflow:plan-question-block-record');

const MAX_QUESTION_CHARS = 6000;
const MAX_FILES = 100;
/** The refused save is still waiting for its 409, so the diff is time-boxed. */
const COLLECT_TIMEOUT_MS = 15_000;

/** The causes the plan-question guard records when it blocks. */
const STOP_CAUSES = ['plan_question_budget_exhausted', 'operator_action_wait_exhausted'];
/** Any of these after a stop means the task moved on. */
const RELEASE_CAUSES = [
  'file_saved:question',
  'file_saved:plan',
  'file_saved:verify',
  'question_resolved',
  'intake_question_answered',
  'plan_revision_requested',
];

/** Changed files at the time of the block. `unknown` is never "no changes". */
export interface ImplementationChanges {
  status: 'listed' | 'none' | 'unknown';
  files: string[];
  totalFiles: number;
  worktreePath: string | null;
  note?: string;
}

/** What the block's transition metadata carries. */
export interface PlanQuestionBlockRecord {
  pendingQuestion: string;
  implementationChanges: ImplementationChanges;
}

/** Git and DB probes, injectable for tests. */
export interface BlockRecordProbes {
  latestWorktree(taskId: number): Promise<string | null>;
  baseBranch(taskId: number): Promise<string | null>;
  usable(path: string): boolean | Promise<boolean>;
  resolveBase(path: string, branch: string | null): Promise<string | null>;
  /** Must throw when the changes cannot be read. */
  diff(path: string, branch: string | null): Promise<{ filename: string }[]>;
}

// NOTE: Git modules are imported inside each probe so loading this module pulls no git code in.
const defaultProbes: BlockRecordProbes = {
  async latestWorktree(taskId) {
    const session = await prisma.agentSession.findFirst({
      where: { config: { taskId }, worktreePath: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { worktreePath: true },
    });
    return session?.worktreePath ?? null;
  },
  async baseBranch(taskId) {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { theme: { select: { defaultBranch: true } } },
    });
    return task?.theme?.defaultBranch ?? null;
  },
  async usable(path) {
    const { canReuseWorktree } =
      await import('../agents/orchestrator/git-operations/worktree/worktree-usable');
    return canReuseWorktree(path);
  },
  async resolveBase(path, branch) {
    const { resolveBaseRef } =
      await import('../agents/orchestrator/git-operations/core/diff-structured');
    return resolveBaseRef(path, branch);
  },
  async diff(path, branch) {
    const { getDiff } = await import('../agents/orchestrator/git-operations/core/diff-structured');
    return getDiff(path, undefined, branch, { strict: true });
  },
};

const unknown = (note: string, worktreePath: string | null): ImplementationChanges => ({
  status: 'unknown',
  files: [],
  totalFiles: 0,
  worktreePath,
  note,
});

async function readChanges(
  taskId: number,
  probes: BlockRecordProbes,
  found: { path: string | null },
): Promise<ImplementationChanges> {
  const path = await probes.latestWorktree(taskId);
  found.path = path;
  if (!path) return unknown('no worktree is recorded for the task', null);
  if (!(await probes.usable(path))) return unknown('the worktree is not usable', path);
  const branch = await probes.baseBranch(taskId);
  // Without a base the diff would miss committed work.
  if (!(await probes.resolveBase(path, branch))) return unknown('no base ref was found', path);
  const files = (await probes.diff(path, branch)).map((f) => f.filename);
  return {
    status: files.length > 0 ? 'listed' : 'none',
    files: files.slice(0, MAX_FILES),
    totalFiles: files.length,
    worktreePath: path,
  };
}

/**
 * Collect what a question-budget block should keep. Never throws: stopping the
 * question loop matters more than a complete record.
 *
 * @param taskId - Blocked task / 対象タスク
 * @param questionContent - The question that was about to be asked / 出そうとした質問
 * @param probes - Git and DB probes / git と DB の読み取り
 * @param timeoutMs - Limit for reading the changes / 変更の読み取りの制限時間
 * @returns The record; unreadable changes are `unknown` / 記録
 */
export async function collectPlanQuestionBlockRecord(
  taskId: number,
  questionContent: string,
  probes: BlockRecordProbes = defaultProbes,
  timeoutMs: number = COLLECT_TIMEOUT_MS,
): Promise<PlanQuestionBlockRecord> {
  const pendingQuestion =
    questionContent.length > MAX_QUESTION_CHARS
      ? `${questionContent.slice(0, MAX_QUESTION_CHARS)}\n（以下省略: 全${questionContent.length}字）`
      : questionContent;
  const found: { path: string | null } = { path: null };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ImplementationChanges>((resolve) => {
    timer = setTimeout(
      () => resolve(unknown('reading the changes timed out', found.path)),
      timeoutMs,
    );
  });
  const read = readChanges(taskId, probes, found).catch((err: unknown) => {
    log.warn({ err, taskId }, '[plan-question] could not read the implementation changes');
    return unknown(err instanceof Error ? err.message : String(err), found.path);
  });
  const implementationChanges = await Promise.race([read, timeout]);
  clearTimeout(timer);
  return { pendingQuestion, implementationChanges };
}

/** The history read of {@link buildPlanQuestionBlockSection}, injectable for tests. */
export interface BlockSectionDeps {
  /** The newest transition that is either a budget stop or a release. */
  findLatest(taskId: number): Promise<{ cause: string; metadata: string | null } | null>;
}

const defaultSectionDeps: BlockSectionDeps = {
  findLatest: (taskId) =>
    prisma.workflowTransition.findFirst({
      where: { taskId, cause: { in: [...STOP_CAUSES, ...RELEASE_CAUSES] } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { cause: true, metadata: true },
    }) as ReturnType<BlockSectionDeps['findLatest']>,
};

function changeLines(changes: ImplementationChanges | undefined, ja: boolean): string[] {
  if (!changes || changes.status === 'unknown') {
    const note = changes?.note ? ` (${changes.note})` : '';
    return [
      ja
        ? `停止時の変更は確認できませんでした${note}。作業ツリーを確かめてください。`
        : `The changes at the stop could not be checked${note}. Inspect the working tree.`,
    ];
  }
  if (changes.status === 'none') {
    return [ja ? '停止時点の変更はありませんでした。' : 'There were no changes at the stop.'];
  }
  const total =
    changes.totalFiles > changes.files.length
      ? [ja ? `（先頭${changes.files.length}件を表示）` : `(first ${changes.files.length} shown)`]
      : [];
  return [
    ja
      ? `変更ファイル（全${changes.totalFiles}件）:`
      : `Changed files (${changes.totalFiles} in total):`,
    ...changes.files.map((f) => `- \`${f}\``),
    ...total,
  ];
}

/**
 * The implementer-prompt section for a task resumed after a question-budget
 * block.
 *
 * @param taskId - Task / タスクID
 * @param language - Output language / 出力言語
 * @param deps - History read / 履歴の読み取り
 * @returns The section (leading blank line), or '' when not applicable / 節または空文字
 */
export async function buildPlanQuestionBlockSection(
  taskId: number,
  language: 'ja' | 'en',
  deps: BlockSectionDeps = defaultSectionDeps,
): Promise<string> {
  try {
    const latest = await deps.findLatest(taskId);
    if (!latest || !STOP_CAUSES.includes(latest.cause)) return '';
    const meta = JSON.parse(latest.metadata ?? '{}') as Partial<PlanQuestionBlockRecord> & {
      axis?: string;
    };
    if (!meta.pendingQuestion) return '';
    const ja = language === 'ja';
    const changes = meta.implementationChanges;
    const axis = meta.axis ?? 'agent';
    return [
      '',
      '',
      ja ? '## 質問の上限で停止したときの記録' : '## Record of the stop at the question limit',
      ja
        ? `停止した軸: ${axis}。上限は戻らないため、同じ軸の次の質問は保存されず再び blocked になります。`
        : `Exhausted axis: ${axis}. The budget does not reset, so the next question on this axis is refused and blocks the task again.`,
      ja ? '### 出そうとした質問' : '### The question that was about to be asked',
      // The body holds ``` fences, so it is wrapped in tildes.
      '~~~~',
      meta.pendingQuestion,
      '~~~~',
      ja ? '### 停止時点の実装の変更' : '### Implementation changes at the stop',
      ...changeLines(changes, ja),
      ...(changes?.worktreePath
        ? [
            ja
              ? `記録上の worktree: \`${changes.worktreePath}\`（記録用です。作業は現在の cwd で行い、このパスへ移動しないこと）`
              : `Recorded worktree: \`${changes.worktreePath}\` (for the record only; work in the current cwd and do not move there)`,
          ]
        : []),
    ].join('\n');
  } catch (err) {
    log.warn({ err, taskId }, '[plan-question] block record section unavailable');
    return '';
  }
}
