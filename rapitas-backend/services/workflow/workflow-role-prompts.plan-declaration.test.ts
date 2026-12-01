/**
 * workflow-role-prompts — planner is told to emit the machine-readable
 * json:plan-declaration fence (task 1218), in both languages.
 */
import { describe, expect, test } from 'bun:test';
import { buildRoleTexts } from './workflow-role-prompts';
import { parsePlanDeclaration } from './plan-deviation/declaration-parser';

describe('planner plan-declaration guidance (task 1218)', () => {
  for (const lang of ['ja', 'en'] as const) {
    test(`${lang} planner instruction asks for the json:plan-declaration fence`, () => {
      const texts = buildRoleTexts(1218, { title: 'Probe', description: null }, lang);
      expect(texts.planner.instruction).toContain('```json:plan-declaration');
      expect(texts.planner.instruction).toContain('"externalHosts"');
    });

    test(`${lang} example fence in the instruction parses as a non-ambiguous declaration`, () => {
      const texts = buildRoleTexts(1218, { title: 'Probe', description: null }, lang);
      const parsed = parsePlanDeclaration(texts.planner.instruction);
      expect(parsed.source).toBe('fence');
      expect(parsed.ambiguous).toBe(false);
    });

    test(`${lang} instruction asks for listed files, not folder patterns (task 1679)`, () => {
      const texts = buildRoleTexts(1679, { title: 'Probe', description: null }, lang);
      const { instruction } = texts.planner;
      expect(instruction).toContain(
        lang === 'ja' ? 'ファイルを1つずつ書く' : 'list each file you will actually add or modify',
      );
      expect(instruction).toContain(
        lang === 'ja'
          ? 'フォルダ全体の指定は使わないでください'
          : 'Do not use patterns over existing folders',
      );
      const { files } = parsePlanDeclaration(instruction).declaration;
      expect(files.some((f) => f.includes('**') || f.endsWith('/'))).toBe(false);
    });
  }
});
