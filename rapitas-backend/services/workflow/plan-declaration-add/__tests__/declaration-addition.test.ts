/**
 * declaration-addition tests
 *
 * The pure half of adding files to an approved plan's declaration (task 1892):
 * which written paths are accepted, and that only the real declaration fence is
 * rewritten while the rest of the plan stays byte for byte.
 */
import { describe, expect, test } from 'bun:test';
import { parsePlanDeclaration } from '../../plan-deviation/declaration-parser';
import { addFilesToDeclaration, validateAdditionPaths } from '../declaration-addition';

const GATE = 'rapitas-backend/services/agents/verification/verifier-project-lint.ts';

const fence = (body: string) => '```json:plan-declaration\n' + body + '\n```';
const BODY =
  '{"version":1,"files":["rapitas-backend/services/a/a.ts"],"commands":["bun"],"externalHosts":["example.com"]}';

const reasonOf = (file: unknown) => {
  const result = validateAdditionPaths([file]);
  return result.ok ? 'accepted' : result.rejected[0].reason;
};

describe('validateAdditionPaths', () => {
  test.each([
    [12, 'not_a_string'],
    [null, 'not_a_string'],
    ['   ', 'empty'],
    ['services/a\u0007.ts', 'invalid_characters'],
    ['services/`a`.ts', 'invalid_characters'],
    ['services/**/a.ts', 'glob'],
    ['services/a?.ts', 'glob'],
    ['services/{a,b}.ts', 'glob'],
    ['services/agents/', 'directory'],
    ['package.json', 'no_separator'],
    ['services//a.ts', 'invalid_segment'],
    ['services/./a.ts', 'invalid_segment'],
    ['services/agents', 'not_a_file'],
    ['rapitas-backend/prisma/schema/task.prisma', 'schema_path'],
    ['Prisma/Schema/task.prisma', 'schema_path'],
  ])('rejects %p as %s', (file, reason) => {
    expect(reasonOf(file)).toBe(reason);
  });

  test('normalizes separators before judging', () => {
    expect(validateAdditionPaths([' .\\services\\a\\b.ts '])).toEqual({
      ok: true,
      files: ['services/a/b.ts'],
    });
    expect(reasonOf('C:\\repo\\services\\a.ts')).toBe('absolute_path');
    expect(reasonOf('/repo/services/a.ts')).toBe('absolute_path');
    expect(reasonOf('..\\services\\a.ts')).toBe('invalid_segment');
    expect(reasonOf('rapitas-backend\\prisma\\schema\\a.prisma')).toBe('schema_path');
  });

  test('keeps bracket names and folds case duplicates', () => {
    expect(
      validateAdditionPaths([
        'app/tasks/[id]/page.tsx',
        'App/Tasks/[id]/Page.tsx',
        '.husky/pre-push',
      ]),
    ).toEqual({ ok: true, files: ['app/tasks/[id]/page.tsx', '.husky/pre-push'] });
  });

  test('reports every rejected entry as written', () => {
    expect(validateAdditionPaths([GATE, 'a\\', 'x.ts'])).toEqual({
      ok: false,
      rejected: [
        { file: 'a\\', reason: 'directory' },
        { file: 'x.ts', reason: 'no_separator' },
      ],
    });
  });
});

describe('addFilesToDeclaration', () => {
  test('rewrites only the real declaration fence', () => {
    const quoted = '````markdown\n' + fence('{"version":1,"files":["x/y.ts"]}') + '\n````';
    const body = '{\n  "version": 1,\n  "files": ["rapitas-backend/services/a/a.ts",],\n';
    const rest = '  "commands": ["bun"],\n  "externalHosts": ["example.com"]\n}';
    const plan = `# plan\n\n${quoted}\n\n${fence(body + rest)}\n\n## after\n`.replace(
      /\n/g,
      '\r\n',
    );

    const result = addFilesToDeclaration(plan, [GATE]);
    if (!result.ok) throw new Error('expected a rewrite');

    const parsed = parsePlanDeclaration(result.content).declaration;
    expect(parsed.files).toEqual(['rapitas-backend/services/a/a.ts', GATE]);
    expect(parsed.commands).toEqual(['bun']);
    expect(parsed.externalHosts).toEqual(['example.com']);
    expect(result.content).toContain(quoted.replace(/\n/g, '\r\n'));
    expect(result.content.endsWith('\r\n\r\n## after\r\n')).toBe(true);
    expect(result.content.replace(/\r\n/g, '')).not.toContain('\n');
    expect(result.added).toEqual([GATE]);
  });

  test('keeps a one-line declaration on one line', () => {
    const result = addFilesToDeclaration(fence(BODY), [GATE]);
    if (!result.ok) throw new Error('expected a rewrite');
    expect(result.content.split('\n')).toHaveLength(3);
  });

  test('leaves the plan untouched when the file is already covered, package-relative too', () => {
    const plan = fence('{"version":1,"files":["services/a/a.ts"]}');
    const file = 'rapitas-backend/services/a/a.ts';
    expect(addFilesToDeclaration(plan, [file])).toEqual({
      ok: true,
      content: plan,
      added: [],
      alreadyDeclared: [file],
    });
  });

  test.each([
    ['no fence', '# plan\n\n- services/a/a.ts\n'],
    ['broken JSON', fence('{"version":1,"files":[')],
    ['empty files', fence('{"version":1,"files":[]}')],
    ['not an object', fence('[1]')],
  ])('refuses a plan with %s', (_label, plan) => {
    expect(addFilesToDeclaration(plan, [GATE])).toEqual({ ok: false });
  });
});
