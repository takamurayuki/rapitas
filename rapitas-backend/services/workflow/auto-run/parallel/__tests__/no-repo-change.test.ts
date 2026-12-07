/**
 * no-repo-change.test
 *
 * Task 1830 case table: how the `"repositoryChanges":"none"` field of the plan
 * declaration is read, that anything but that exact shape keeps the old
 * behaviour, and that the planner guidance's example reads as declared.
 */
import { describe, expect, test } from 'bun:test';
import {
  PLAN_DECLARATION_GUIDANCE,
  parsePlanDeclaration,
} from '../../../plan-deviation/declaration-parser';
import { noteContradiction, readNoRepoChange } from '../no-repo-change';

const fence = (body: string) => `\`\`\`json:plan-declaration\n${body}\n\`\`\`\n`;
const declared = (extra: Record<string, unknown>) =>
  `# plan\n\n${fence(JSON.stringify({ version: 1, commands: [], externalHosts: [], ...extra }))}`;

const EXEMPT = { exempt: true, conflict: false };
const CONFLICT = { exempt: false, conflict: true };
const NONE = { exempt: false, conflict: false };
const MARK = { repositoryChanges: 'none' };

describe('readNoRepoChange', () => {
  test.each([
    ['mark with empty files', declared({ ...MARK, files: [] }), EXEMPT],
    ['mark without a files field', declared(MARK), EXEMPT],
    ['CRLF line endings', declared({ ...MARK, files: [] }).replace(/\n/g, '\r\n'), EXEMPT],
    ['trailing comma', fence('{"version":1,"files":[],"repositoryChanges":"none",}'), EXEMPT],
    [
      'prose naming files beside the mark',
      `調査対象: \`rapitas-backend/tsconfig.json\`\n\n${declared({ ...MARK, files: [] })}`,
      EXEMPT,
    ],
    ['mark with a file', declared({ ...MARK, files: ['a/b/c.ts'] }), CONFLICT],
    ['mark with a workflow record', declared({ ...MARK, files: ['verify.md'] }), CONFLICT],
    ['mark with files not a list', declared({ ...MARK, files: 'a/b/c.ts' }), CONFLICT],
    ['mark with a blank file entry', declared({ ...MARK, files: [''] }), CONFLICT],
    ['mark with null files', declared({ ...MARK, files: null }), CONFLICT],
    [
      'mark beside a second declaration fence',
      `${declared({ ...MARK, files: [] })}\n${declared({ files: ['a/b/c.ts'] })}`,
      CONFLICT,
    ],
    ['no mark, empty files', declared({ files: [] }), NONE],
    ['value None', declared({ repositoryChanges: 'None', files: [] }), NONE],
    ['value with spaces', declared({ repositoryChanges: ' none ', files: [] }), NONE],
    ['full-width value', declared({ repositoryChanges: 'ｎｏｎｅ', files: [] }), NONE],
    ['boolean value', declared({ repositoryChanges: true, files: [] }), NONE],
    ['broken JSON', fence('{"files":[] "repositoryChanges":"none"}'), NONE],
    ['mark outside any fence', '# plan\n\n"repositoryChanges":"none"\n', NONE],
    ['mark in another fence', '```json\n{"repositoryChanges":"none","files":[]}\n```\n', NONE],
    ['empty plan', '', NONE],
    ['no plan', null, NONE],
  ])('%s', (_name, plan, expected) => {
    expect(readNoRepoChange(plan)).toEqual(expected);
  });

  test('a contradiction is reported as a parse warning', () => {
    const { warnings } = parsePlanDeclaration(declared({ ...MARK, files: ['a/b/c.ts'] }));
    expect(warnings.join(' ')).toContain('repositoryChanges');
  });

  test('a plan without the field keeps the declaration shape it had', () => {
    const { declaration } = parsePlanDeclaration(declared({ files: ['a/b/c.ts'] }));
    expect(declaration).toEqual({
      version: 1,
      files: ['a/b/c.ts'],
      commands: [],
      externalHosts: [],
    });
  });
});

describe('noteContradiction', () => {
  test.each([
    [true, true],
    [false, false],
  ])('conflict=%p → noted=%p', (conflict, noted) => {
    const out = noteContradiction({ detail: 'x'.repeat(400) }, conflict);
    // The held row keeps the first 300 characters only.
    expect(out.detail.slice(0, 300).includes('repositoryChanges')).toBe(noted);
  });
});

describe('planner guidance', () => {
  test.each(['ja', 'en'] as const)('%s example without changes reads as declared', (lang) => {
    const body = /`(\{"version":1,"files":\[\],[^`]*\})`/.exec(PLAN_DECLARATION_GUIDANCE[lang]);
    expect(readNoRepoChange(fence(body?.[1] ?? ''))).toEqual(EXEMPT);
  });

  // Two fences in the instruction invite a plan with two, which voids the declaration.
  test.each(['ja', 'en'] as const)('%s guidance shows a single declaration fence', (lang) => {
    expect(PLAN_DECLARATION_GUIDANCE[lang].match(/```json:plan-declaration\n/g)).toHaveLength(1);
  });
});
