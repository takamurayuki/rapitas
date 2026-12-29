/**
 * task-fit.screen-instruction.test
 *
 * The screen-change definition and the internal-fix declaration (#2056): what the researcher
 * is told, through the production prompt, and what the parser accepts.
 */
import { describe, it, expect, mock } from 'bun:test';

const none = async () => '';
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config', () => ({ prisma: {} }));
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../../config/database', () => ({ prisma: {} }));
mock.module('../workflow-stage-timing', () => ({
  observeWorkflowStage: (_t: number, _s: string, fn: () => unknown) => fn(),
}));
mock.module('../workflow-memory-context', () => ({ buildMemoryContext: none }));
mock.module('../workflow-context-snapshot', () => ({
  snapshotSection: (_t: number, _k: string, fn: () => unknown) => fn(),
}));
mock.module('../workflow-hypothesis-context', () => ({ buildHypothesisContext: none }));
mock.module('../../memory/playbook/playbook-inject', () => ({ buildPlaybookContext: none }));
mock.module('../report-deliverable/report-body', () => ({ buildReportBodySection: none }));
mock.module('../phase-critic', () => ({
  buildCriticFeedback: none,
  buildCriticLessonsSection: none,
}));
// NOTE: The researcher context now imports this module directly (task 2187); mock it so the
// real one does not pull in report-body's readReportBody, which the mock above omits.
mock.module('../phase-critic/phase-critic-gate.context', () => ({
  buildCriticExhaustedFeedback: none,
}));
mock.module('../workflow-context-metrics', () => ({ recordContextMetrics: async () => {} }));
mock.module('../learning/repair-risk-tactic-section', () => ({
  buildRepairRiskTacticSection: none,
}));

const { extractTaskFit, TASK_FIT_INSTRUCTION } = await import('./task-fit');
const { buildResearcherContext } = await import('../workflow-researcher-context');

const EXTENSIONS = ['.tsx', '.jsx', '.vue', '.svelte', '.css', '.scss', '.sass', '.less', '.html'];
const texts = { instruction: 'I', premiseAudit: 'P', items: 'T', output: 'O' };
const context = (language: 'ja' | 'en') =>
  buildResearcherContext(
    7,
    { title: 't', description: null },
    language,
    'standard',
    'INFO',
    texts as never,
    'Q',
    'STYLE',
  );
const fit = (extra: object) =>
  extractTaskFit(
    `\`\`\`json task-fit\n${JSON.stringify({ plannedFiles: ['src/a.tsx'], ...extra })}\n\`\`\``,
  )!;

describe('screen-change definition', () => {
  for (const language of ['ja', 'en'] as const) {
    it(`researcher context carries the generalized definition (${language})`, async () => {
      const prompt = await context(language);
      expect(prompt).toContain(TASK_FIT_INSTRUCTION[language]);
      const line = prompt.split('\n').find((l) => l.startsWith('- changesScreen:'))!;
      for (const ext of EXTENSIONS) expect(line).toContain(ext);
      // Any project's screen counts, not only rapitas's own frontend.
      expect(line).toContain(language === 'ja' ? 'に限らず' : 'not only');
      expect(line).toContain('src/');
      expect(prompt).toContain('- screenInternalFix:');
      expect(prompt).toContain('"screenInternalFix":{"declared":false,"reason":""}');
    });
  }
});

describe('screenInternalFix', () => {
  it('reads a declaration with a reason', () => {
    expect(
      fit({ screenInternalFix: { declared: true, reason: ' 型の整理だけ ' } }).screenInternalFix,
    ).toEqual({ declared: true, reason: '型の整理だけ' });
  });

  it('ignores a declaration without a reason', () => {
    for (const screenInternalFix of [
      { declared: true },
      { declared: true, reason: '' },
      { declared: true, reason: '　　' },
      { declared: 'true', reason: 'x' },
      { declared: false, reason: 'x' },
      true,
      'internal fix',
      null,
    ]) {
      expect(fit({ screenInternalFix }).screenInternalFix).toBeUndefined();
    }
    expect(fit({}).screenInternalFix).toBeUndefined();
  });
});
