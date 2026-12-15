/**
 * report-body-handoff.test
 *
 * A report saved through the save handler reaches every role's context built by
 * buildRoleContext (task 1868).
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { addTask, db, fakeDatabaseModule, resetDb } from './report-body.test-helpers';

// The lesson distillation would start the aux-AI CLI.
const ORIGINAL_CRITIC_LESSONS = process.env.RAPITAS_CRITIC_LESSONS;
process.env.RAPITAS_CRITIC_LESSONS = '0';
afterAll(() => {
  if (ORIGINAL_CRITIC_LESSONS === undefined) delete process.env.RAPITAS_CRITIC_LESSONS;
  else process.env.RAPITAS_CRITIC_LESSONS = ORIGINAL_CRITIC_LESSONS;
});

mock.module('../../../config/database', fakeDatabaseModule);
mock.module('../workflow-memory-context', () => ({
  buildMemoryContext: async () => '',
  applyOutcomeWeighting: (entries: unknown[]) => entries,
  renderMemorySection: () => '',
  TEXT: { ja: {}, en: {} },
}));
mock.module('../workflow-context-metrics', () => ({
  recordContextMetrics: async () => {},
  computeSectionMetrics: () => ({ sections: [], totalChars: 0, totalEstTokens: 0 }),
  estimateTokens: () => 0,
}));

const { handleSaveFile } =
  await import('../../../routes/workflow/handlers/workflow-handlers-files');
const { buildRoleContext } = await import('../workflow-context-builder');
const { PromptSections, splitIntoSections } = await import('../resume-prompt/prompt-sections');

const ROLES = ['researcher', 'planner', 'implementer', 'verifier', 'auto_verifier'] as const;
const TASK = { title: 'Report task', description: 'analyse the bounces' };
const HEADING = '# 報告の本文';
const GET_URL = 'http://127.0.0.1:3001/workflow/tasks/910001/files/report';
const ID = 910001;

const save = (content: string) =>
  handleSaveFile({
    params: { taskId: String(ID), fileType: 'report' },
    body: content,
    set: { status: 200 },
  });

const contexts = () => Promise.all(ROLES.map((role) => buildRoleContext(ID, role, TASK)));

beforeEach(() => {
  resetDb();
  addTask(ID);
});

describe('report body hand-off', () => {
  test('hands the saved report to every role', async () => {
    await save('台帳: 完了タスク 1819 の指摘は14件');
    for (const [index, ctx] of (await contexts()).entries()) {
      expect({ role: ROLES[index], has: ctx.includes('指摘は14件') }).toEqual({
        role: ROLES[index],
        has: true,
      });
      expect(ctx).toContain(HEADING);
      expect(ctx).toContain(GET_URL);
    }
  });

  test('adds no report section when no report exists', async () => {
    for (const ctx of await contexts()) expect(ctx).not.toContain(HEADING);
    await save('本文');
    for (const ctx of await contexts()) expect(ctx).toContain(HEADING);
  });

  test('treats a blank report as absent', async () => {
    await save('実の本文');
    for (const ctx of await contexts()) expect(ctx).toContain(HEADING);
    await save('  \n\t\n  ');
    for (const ctx of await contexts()) expect(ctx).not.toContain(HEADING);
  });

  test('cuts a report only above the context cap', async () => {
    const exact = `HEAD${'a'.repeat(19_992)}TAIL`;
    await save(exact);
    for (const ctx of await contexts()) {
      expect(ctx).toContain(exact);
      expect(ctx).not.toContain('…[中略');
    }
    const over = `HEAD${'a'.repeat(19_993)}TAIL`;
    await save(over);
    for (const ctx of await contexts()) {
      expect(ctx).not.toContain(over);
      expect(ctx).toContain('…[中略');
      expect(ctx).toContain('HEADaaaa');
      expect(ctx).toContain('aaaaTAIL');
      expect(ctx).toContain(GET_URL);
    }
  });

  test('continues without the report when the read fails', async () => {
    await save('読めない本文');
    expect(await buildRoleContext(ID, 'implementer', TASK)).toContain('読めない本文');
    db.failReportRead = true;
    for (const ctx of await contexts()) {
      expect(ctx).toContain('Report task');
      expect(ctx).not.toContain(HEADING);
    }
  });

  test.each(['implementer', 'verifier'] as const)(
    'registers the section so a resumed %s resends it only when changed',
    async (role) => {
      await save('再開で比べる本文');
      const sections = new PromptSections();
      const ctx = await buildRoleContext(ID, role, TASK, 'ja', 'comprehensive', sections);
      const report = sections.list().find((s) => s.key === 'reportBody');
      expect(report?.policy).toBe('on_change');
      expect(report?.text).toContain('再開で比べる本文');
      expect(splitIntoSections(ctx, sections.list())).not.toBeNull();
    },
  );

  test('writes the section in English for an English run', async () => {
    await save('english run body');
    const ctx = await buildRoleContext(ID, 'verifier', TASK, 'en');
    expect(ctx).toContain('# Report body');
    expect(ctx).toContain('english run body');
  });
});
