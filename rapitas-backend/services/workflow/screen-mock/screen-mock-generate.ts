/**
 * screen-mock-generate
 *
 * Draws one round of three mocks (#1913): the design rules and the current screen are read,
 * the usage context is asked for (#2285), then the three mocks. Not responsible for saving
 * the round or its question (screen-mock-settle.ts).
 */
import { createLogger } from '../../../config/logger';
import { parseSpecArray } from '../../intake/spec-quality-checker';
import { extractTaskFit } from '../task-fit/task-fit';
import {
  MOCK_COUNT,
  MOCK_GENERATION_TIMEOUT_MS,
  buildMockPrompt,
  type ScreenMock,
} from './screen-mock-question';
import { readMockOrAskAgain } from './screen-mock-reread';
import { formatCurrentScreenSection, readCurrentScreen } from './screen-mock-current-screen';
import { readMockDesignRules } from './screen-mock-design-rules';
import { readPastNotesSection } from './screen-mock-past-notes';
import { askUsageContext, type UsageContext } from './screen-mock-usage-context';
import type { MockTask } from './screen-mock-settle';

// NOTE: Same logger name as before the split, so existing log searches still find these lines.
const log = createLogger('screen-mock-settle');

/** Longest part of the research that goes into an instruction. */
export const RESEARCH_CHARS = 6_000;

export class MockTimeoutError extends Error {}

/**
 * Send one instruction to the model under the wall-clock cap.
 *
 * @param prompt - The user message / 指示
 * @returns The model's text / モデルの出力
 * @throws {MockTimeoutError} No answer within the cap / 時間切れ
 */
export async function generateOne(prompt: string): Promise<string | null> {
  const { sendAIMessage } = await import('../../../utils/ai-client');
  const { DEFAULT_MODELS } = await import('../../../utils/ai-client/types');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new MockTimeoutError('timeout')), MOCK_GENERATION_TIMEOUT_MS);
  });
  try {
    const res = await Promise.race([
      sendAIMessage({
        provider: 'claude',
        model: DEFAULT_MODELS.claude,
        maxTokens: 12_000,
        messages: [{ role: 'user', content: prompt }],
      }),
      timeout,
    ]);
    return res.content;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** What one round produced. */
export type MockRoundOutcome =
  | { mocks: ScreenMock[]; usageContext: UsageContext | null }
  | { failure: string };

/**
 * Draw the three mocks of one round.
 *
 * @param task - The task / タスク
 * @param input - Earlier mocks and rejections / 前回の案と却下理由
 * @param researchMd - The saved research / 調査結果
 * @returns The mocks with their usage context, or a failure code / 3案、または失敗の理由
 */
export async function generate(
  task: MockTask,
  input: { rejections: { round: number; reason: string }[]; previous: ScreenMock[] },
  researchMd: string,
): Promise<MockRoundOutcome> {
  const rules = await readMockDesignRules(task.id);
  if (!rules.ok) return { failure: 'design_doc_unreadable' };
  // NOTE: The model has no tools; without the source it draws the screen from the feature name.
  const planned = extractTaskFit(researchMd)?.plannedFiles ?? [];
  const currentScreenSection = formatCurrentScreenSection(await readCurrentScreen(planned));
  const taskInput = {
    title: task.title,
    description: task.description ?? '',
    criteria: parseSpecArray(task.acceptanceCriteria),
    constraints: parseSpecArray(task.constraints),
    researchExcerpt: researchMd.slice(0, RESEARCH_CHARS),
    rejections: input.rejections,
  };
  const usageContext = await askUsageContext(taskInput, generateOne, task.id);
  const past = await readPastNotesSection(task.id);
  const prompts = ([1, 2, 3] as const).map((variant) =>
    buildMockPrompt({
      ...taskInput,
      currentScreenSection,
      designDoc: rules.designDoc,
      uxChecklist: rules.uxChecklist,
      usageContext,
      variant,
      previous: input.previous,
    }).concat(past),
  );
  const outputs = await Promise.allSettled(prompts.map((prompt) => generateOne(prompt)));
  const rejected = outputs.find((o) => o.status === 'rejected');
  if (rejected && rejected.status === 'rejected') {
    log.warn({ err: rejected.reason, taskId: task.id }, '[screen-mock] generation failed');
    return {
      failure: rejected.reason instanceof MockTimeoutError ? 'timeout' : 'generation_failed',
    };
  }
  const reads = await Promise.all(
    outputs.map((o, i) =>
      readMockOrAskAgain(prompts[i], o.status === 'fulfilled' ? (o.value ?? '') : '', generateOne),
    ),
  );
  const parsed = reads.map((r) => (r.ok ? r.mock : null));
  if (parsed.length !== MOCK_COUNT || parsed.some((p) => p === null)) {
    // NOTE: Without the reason a refused mock could not be told from a broken model answer:
    // every real generation failed on `<html lang>` and nothing recorded why (task 1938).
    log.warn(
      { taskId: task.id, reasons: reads.map((r) => (r.ok ? 'ok' : r.reason)) },
      '[screen-mock] generated mock refused',
    );
    return { failure: 'invalid_mock' };
  }
  const mocks = parsed.map((p, i) => ({ id: `mock-${i + 1}`, ...p! }));
  if (usageContext && mocks.some((m) => !m.fit)) {
    log.warn({ taskId: task.id }, '[screen-mock] a mock has no usage fit sentence');
  }
  return { mocks, usageContext };
}
