/**
 * report-body-critic.test
 *
 * The plan critic receives the saved report as reference material, through
 * applyPhaseCriticGate (task 1868).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { addTask, db, fakeDatabaseModule, resetDb } from './report-body.test-helpers';
import type { CriticContext } from '../phase-critic/phase-critic.input';

const critiquePhase = mock(async (_phase: string, _content: string, _context?: CriticContext) => ({
  verdict: 'pass' as const,
  severity: 0,
  reasons: [] as string[],
  inputTruncated: false,
}));

mock.module('../../../config/database', fakeDatabaseModule);
const realCritic = { ...(await import('../phase-critic/phase-critic')) };
mock.module('../phase-critic/phase-critic', () => ({
  ...realCritic,
  critiquePhase,
  isPhaseCriticEnabled: () => true,
}));

const { handleSaveFile } =
  await import('../../../routes/workflow/handlers/workflow-handlers-files');
const { applyPhaseCriticGate } = await import('../phase-critic/phase-critic-gate');
const { buildCriticUserMessage } = await import('../phase-critic/phase-critic.input');
const { DEFAULT_MAX_PROMPT_TOKENS, estimateTokens } =
  await import('../../../utils/ai-client/prompt-size-guard');

const ID = 920001;
const HEADING = '# 報告の本文';

const save = (content: string) =>
  handleSaveFile({
    params: { taskId: String(ID), fileType: 'report' },
    body: content,
    set: { status: 200 },
  });

/** Run the gate and return the user message the critic would be sent. */
async function critique(phase: 'research' | 'plan') {
  critiquePhase.mockClear();
  const currentStatus = phase === 'plan' ? 'plan_created' : 'research_done';
  await applyPhaseCriticGate({ taskId: ID, phase, content: '# 計画\n手順', currentStatus });
  expect(critiquePhase).toHaveBeenCalledTimes(1);
  return buildCriticUserMessage('# 計画\n手順', critiquePhase.mock.calls[0]![2]);
}

beforeEach(() => {
  resetDb();
  addTask(ID, { workflowStatus: 'plan_created' });
});

describe('report body for the plan critic', () => {
  test('passes the saved report to the plan critic', async () => {
    await save('分析の本文: 差し戻しの原因は3種類');
    const { message } = await critique('plan');
    expect(message).toContain(HEADING);
    expect(message).toContain('差し戻しの原因は3種類');
    expect(message.indexOf(HEADING)).toBeLessThan(message.indexOf('# 批評対象アーティファクト'));
  });

  test('keeps the report out of the research critique', async () => {
    await save('分析の本文');
    expect((await critique('plan')).message).toContain(HEADING);
    expect((await critique('research')).message).not.toContain(HEADING);
  });

  test('truncates the report for the critic without marking requirements cut', async () => {
    const exact = `HEAD${'b'.repeat(7_992)}TAIL`;
    await save(exact);
    const whole = await critique('plan');
    expect(whole.message).toContain(exact);
    expect(whole.truncated).toBe(false);

    await save(`HEAD${'b'.repeat(7_993)}TAIL`);
    const cut = await critique('plan');
    expect(cut.message).toContain('HEADbbbb');
    expect(cut.message).toContain('bbbbTAIL');
    expect(cut.message).toContain('…[中略');
    expect(cut.truncated).toBe(true);
    expect(cut.requirementsOrArtifactTruncated).toBe(false);
  });

  test('adds no report section when no report exists', async () => {
    expect((await critique('plan')).message).not.toContain(HEADING);
    await save('本文');
    expect((await critique('plan')).message).toContain(HEADING);
  });

  test('continues without the report when the read fails', async () => {
    await save('本文');
    expect((await critique('plan')).message).toContain(HEADING);
    db.failReportRead = true;
    const { message } = await critique('plan');
    expect(message).not.toContain(HEADING);
    expect(message).toContain(`Task ${ID}`);
  });

  test('stays inside the prompt limit with every section at its cap', () => {
    const full = 'あ'.repeat(100_000);
    const { message } = buildCriticUserMessage(full, {
      taskBrief: full,
      acceptanceCriteria: [full],
      referenceArtifact: full,
      reportBody: full,
      priorReasons: ['r'.repeat(500)],
    });
    expect(message).toContain(HEADING);
    expect(estimateTokens(message)).toBeLessThan(DEFAULT_MAX_PROMPT_TOKENS);
  });
});
