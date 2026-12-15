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

  // Text that only mentions or quotes the syntax is not a second declaration.
  const REAL = declared({ ...MARK, files: [] });
  const OPENER = '```json:plan-declaration';
  const QUOTED = fence('{"version":1,"files":["a/b/c.ts"]}');
  test.each([
    ['inline code naming the opener', `開始記号は \`\` ${OPENER} \`\` です。\n\n${REAL}`],
    ['mention ending a line', `開始記号は ${OPENER}\n\n${REAL}`],
    ['mention after the declaration', `${REAL}\n開始記号 ${OPENER} を使った。\n`],
    ['triple-backtick inline span at line start', `${OPENER}\`\`\` は開始記号。\n\n${REAL}`],
    ['one-line HTML comment', `<!-- 構文: ${OPENER} -->\n\n${REAL}`],
    ['multi-line HTML comment', `<!--\n${QUOTED}-->\n\n${REAL}`],
    ['comment opened mid-line', `メモ <!--\n${OPENER}\n-->\n\n${REAL}`],
    ['inside a longer outer fence', `\`\`\`\`markdown\n${QUOTED}\`\`\`\`\n\n${REAL}`],
    ['inside a tilde fence', `~~~\n${QUOTED}~~~\n\n${REAL}`],
    ['inside a blockquote', `> ${OPENER}\n> {"files":["a/b/c.ts"]}\n> \`\`\`\n\n${REAL}`],
    ['inside an indented code block', `説明:\n\n    ${OPENER}\n\n${REAL}`],
    ['comment marker in inline code', `\`<!--\` は使わない。\n\n${REAL}`],
    ['closer glued to the JSON', `${OPENER}\n{"files":[],"repositoryChanges":"none"}\`\`\`\n`],
    ['fence indented under a list item', `- 宣言\n\n  ${REAL.slice(REAL.indexOf(OPENER))}`],
    [
      'glued closer after a backtick in a value',
      `${OPENER}\n{"files":[],"commands":["a\`b"],"repositoryChanges":"none"}\`\`\`\n`,
    ],
    ['comment closed and reopened on one line', `<!-- a\n--> b <!--\n${OPENER}\n-->\n\n${REAL}`],
  ])('%s → still declared', (_name, plan) => {
    expect(readNoRepoChange(plan)).toEqual(EXEMPT);
  });

  test.each([
    ['only inside an HTML comment', `<!--\n${REAL}-->\n`],
    ['only inside an outer fence', `\`\`\`\`markdown\n${REAL}\`\`\`\`\n`],
    ['after a comment that never closes', `<!--\n${REAL}`],
    ['after a code block that never closes', `\`\`\`text\n${REAL}`],
  ])('a declaration %s is not honoured', (_name, plan) => {
    expect(readNoRepoChange(plan).exempt).toBe(false);
  });

  test('a quoted example does not replace the files the plan declares', () => {
    const plan = `<!--\n${REAL}-->\n\n${declared({ files: ['a/b/c.ts'] })}`;
    expect(parsePlanDeclaration(plan).declaration.files).toEqual(['a/b/c.ts']);
    expect(readNoRepoChange(plan)).toEqual(NONE);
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
