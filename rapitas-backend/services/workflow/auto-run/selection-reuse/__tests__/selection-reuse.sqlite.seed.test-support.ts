/**
 * selection-reuse.sqlite.seed.test-support
 *
 * Seed helpers of the selection-reuse SQLite tests (task 1673): plans of
 * realistic size, a theme with running tasks, and planned candidates. Split
 * from selection-reuse.sqlite.test-support.ts (file-size limit), whose module
 * mocks must load first — importing it from here guarantees that.
 */
import { createHash } from 'node:crypto';
import {
  cycleEvents,
  db,
  openPrs,
  repoDir,
  resetCalls,
} from './selection-reuse.sqlite.test-support';

/**
 * A plan.md about as large as a real one (≈20,000 chars): prose, a table and
 * a declaration fence naming `files`.
 *
 * @param files - Declared files / 宣言するファイル
 * @param extra - Extra prose (e.g. a dependency line) / 追記する本文
 * @returns Plan text / 計画の本文
 */
export function bigPlan(files: string[], extra = ''): string {
  const prose: string[] = ['# 実装計画', '', extra, ''];
  for (let i = 0; prose.join('\n').length < 19_000; i++) {
    prose.push(
      `| ${i} | 手順 ${i} の説明。見回りの段階ごとの所要時間を測り、重い段階を減らす | 確認方法 ${i} |`,
      `- [ ] 項目 ${i}: 変更の理由と影響を書く。既存の判定規則は変えない。`,
    );
  }
  const fence = JSON.stringify({ version: 1, files, commands: ['bun'], externalHosts: [] });
  return `${prose.join('\n')}\n\n\`\`\`json:plan-declaration\n${fence}\n\`\`\`\n`;
}

/**
 * Save (or replace) a task's plan row, as the workflow API would.
 *
 * @param taskId - Task / タスクID
 * @param content - Plan text / 本文
 */
export async function savePlan(taskId: number, content: string): Promise<void> {
  const sha256 = createHash('sha256').update(content).digest('hex');
  const sizeBytes = Buffer.byteLength(content);
  await db.workflowFile.upsert({
    where: { taskId_fileType: { taskId, fileType: 'plan' } },
    create: { taskId, fileType: 'plan', content, sha256, sizeBytes },
    update: { content, sha256, sizeBytes },
  });
}

/** Empty every table the fixtures write and the collected output. */
export async function resetDatabase(): Promise<void> {
  await db.agentExecution.deleteMany();
  await db.agentSession.deleteMany();
  await db.developerModeConfig.deleteMany();
  await db.workflowFile.deleteMany();
  await db.taskDependency.deleteMany();
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.activityLog.deleteMany();
  await db.notification.deleteMany();
  await db.themeAutoRun.deleteMany();
  // eslint-disable-next-line local/no-unguarded-task-delete -- throwaway database in a temp dir
  await db.task.deleteMany();
  await db.theme.deleteMany();
  await db.userSettings.deleteMany();
  cycleEvents.length = 0;
  openPrs.length = 0;
  resetCalls();
}

/**
 * Create the user settings row with the given limits.
 *
 * @param global - Global limit / 全体の上限
 * @param perTheme - Per-theme limit / テーマ内の上限
 */
export async function seedSettings(global: number, perTheme: number): Promise<void> {
  delete process.env.AUTO_RUN_GLOBAL_MAX_CONCURRENCY;
  delete process.env.AUTO_RUN_THEME_MAX_CONCURRENCY;
  await db.userSettings.create({
    data: { autoRunMaxConcurrency: global, autoRunMaxConcurrencyPerTheme: perTheme },
  });
}

/**
 * Create a development theme on {@link repoDir}.
 *
 * @param name - Theme name / テーマ名
 * @returns Theme id / テーマID
 */
export async function seedTheme(name = 't'): Promise<number> {
  const theme = await db.theme.create({
    data: { name, isDevelopment: true, workingDirectory: repoDir },
  });
  return theme.id;
}

/** Options of {@link seedTask}. */
export interface SeedTaskOptions {
  status?: string;
  workflowStatus?: string | null;
  description?: string | null;
  priority?: string;
  plan?: string | null;
}

/**
 * Create a top-level task, with an optional plan row.
 *
 * @param themeId - Theme / テーマID
 * @param opts - Fields / 値
 * @returns Task id / タスクID
 */
export async function seedTask(themeId: number, opts: SeedTaskOptions = {}): Promise<number> {
  const task = await db.task.create({
    data: {
      title: 'T',
      themeId,
      status: opts.status ?? 'todo',
      workflowStatus: opts.workflowStatus === undefined ? 'plan_approved' : opts.workflowStatus,
      description: opts.description ?? null,
      priority: opts.priority ?? 'medium',
    },
  });
  if (opts.plan) await savePlan(task.id, opts.plan);
  return task.id;
}

/**
 * Make a task look running: an active queue item and a live agent execution.
 *
 * @param themeId - Theme / テーマID
 * @param taskId - Task / タスクID
 */
export async function markRunning(themeId: number, taskId: number): Promise<void> {
  await db.task.update({
    where: { id: taskId },
    data: { status: 'in-progress', workflowStatus: 'in_progress' },
  });
  await db.workflowQueueItem.create({
    data: { taskId, themeId, status: 'running', currentPhase: 'implement', startedAt: new Date() },
  });
  const config = await db.developerModeConfig.create({ data: { taskId } });
  const session = await db.agentSession.create({
    data: { configId: config.id, status: 'running', startedAt: new Date() },
  });
  await db.agentExecution.create({
    data: {
      sessionId: session.id,
      command: 'implement',
      status: 'running',
      startedAt: new Date(),
      heartbeatAt: new Date(),
    },
  });
}

/**
 * Mark a theme running with a head and companions.
 *
 * @param themeId - Theme / テーマID
 * @param head - Head task / 先頭タスク
 * @param companions - Companion tasks / 同伴タスク
 */
export async function seedAutoRun(
  themeId: number,
  head: number | null,
  companions: number[] = [],
): Promise<void> {
  const since = Date.now();
  await db.themeAutoRun.create({
    data: {
      themeId,
      enabled: true,
      status: 'running',
      currentTaskId: head,
      lastRunAt: new Date(),
      companionTasksJson: JSON.stringify(companions.map((taskId) => ({ taskId, since }))),
    },
  });
}

/** The files every running task and refused candidate declares. */
export const SHARED_FILES = Array.from(
  { length: 15 },
  (_, i) => `rapitas-backend/services/sample/area-${i}/module-${i}.ts`,
);

/**
 * The measured scene: limits 3/3, a head and one companion running, and
 * `count` planned candidates that all declare the running tasks' files.
 *
 * @param count - Candidates / 候補の件数
 * @returns Ids / 作成したID
 */
export async function seedBusyTheme(
  count = 40,
): Promise<{ themeId: number; head: number; companion: number; candidates: number[] }> {
  await seedSettings(3, 3);
  const themeId = await seedTheme();
  const head = await seedTask(themeId, { plan: bigPlan(SHARED_FILES) });
  const companion = await seedTask(themeId, { plan: bigPlan(SHARED_FILES) });
  await markRunning(themeId, head);
  await markRunning(themeId, companion);
  await seedAutoRun(themeId, head, [companion]);
  const candidates: number[] = [];
  for (let i = 0; i < count; i++) {
    candidates.push(await seedTask(themeId, { plan: bigPlan(SHARED_FILES) }));
  }
  return { themeId, head, companion, candidates };
}

/** `task.deferred` events in the order they were written. */
export function deferredEvents(): Array<Record<string, unknown>> {
  return cycleEvents.filter(([e]) => e === 'task.deferred').map(([, p]) => p);
}

/**
 * A short plan: one line of prose and the declaration fence.
 *
 * @param files - Declared files / 宣言するファイル
 * @param extra - Extra prose / 追記する本文
 * @returns Plan text / 計画の本文
 */
export function smallPlan(files: string[], extra = ''): string {
  const fence = JSON.stringify({ version: 1, files, commands: ['bun'], externalHosts: [] });
  return `# 計画\n\n${extra}\n\n\`\`\`json:plan-declaration\n${fence}\n\`\`\`\n`;
}

/**
 * A small running theme: limits 3/3, head and companion running with the
 * given plan files, and candidates with theirs.
 *
 * @param headFiles - Head plan files / 先頭の計画ファイル
 * @param candidateFiles - One file list per candidate / 候補ごとの計画ファイル
 * @returns Ids / 作成したID
 */
export async function seedSmallTheme(
  headFiles: string[],
  candidateFiles: string[][],
): Promise<{ themeId: number; head: number; companion: number; candidates: number[] }> {
  await seedSettings(3, 3);
  const themeId = await seedTheme();
  const head = await seedTask(themeId, { plan: smallPlan(headFiles) });
  const companion = await seedTask(themeId, { plan: smallPlan(['zz/elsewhere/only.ts']) });
  await markRunning(themeId, head);
  await markRunning(themeId, companion);
  await seedAutoRun(themeId, head, [companion]);
  const candidates: number[] = [];
  for (const files of candidateFiles) {
    candidates.push(await seedTask(themeId, { plan: smallPlan(files) }));
  }
  return { themeId, head, companion, candidates };
}
