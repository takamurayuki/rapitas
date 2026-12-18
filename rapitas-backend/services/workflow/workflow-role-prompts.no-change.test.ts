/**
 * workflow-role-prompts no-change block tests (task 2023)
 *
 * Both researcher entry points must tell the researcher how to write the machine
 * block, and the example they show must be one the reader accepts.
 */
import { describe, expect, test } from 'bun:test';
import { buildResearchPrompt } from '../../routes/agents/execution/research/research-prompt-builder';
import { readNoChangeDeclaration } from './no-change-shortcut/declaration';
import { buildRoleTexts } from './workflow-role-prompts';

describe('調査役の指示に修正不要の欄の書き方がある', () => {
  for (const lang of ['ja', 'en'] as const) {
    test(`workflow researcher instructions (${lang})`, () => {
      const out = buildRoleTexts(7, { title: 't', description: null }, lang).researcher.output;

      expect(readNoChangeDeclaration(out)).toBe('declared');
    });
  }

  test('research-only prompt', () => {
    const prompt = buildResearchPrompt('t', 'd', '/w');

    expect(readNoChangeDeclaration(prompt)).toBe('declared');
    // The line alone no longer completes a task.
    expect(prompt).not.toContain('タスクが自動完了します');
  });
});
