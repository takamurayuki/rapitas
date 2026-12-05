/**
 * no-direct-blocked-write.test.mjs
 *
 * Unit tests for the no-direct-blocked-write ESLint rule and its wiring in eslint.config.mjs.
 * Uses the TypeScript parser (the one production lint runs), since espree cannot parse the
 * `as const` / `satisfies` shapes the rule has to see through.
 */

import { describe, expect, it } from 'bun:test';
import { fileURLToPath } from 'node:url';
import tsparser from '@typescript-eslint/parser';
import { ESLint, Linter } from 'eslint';
import rule from './no-direct-blocked-write.mjs';

/**
 * Runs the rule against `code` and returns the reported message ids.
 *
 * @param {string} code - source to lint / 対象ソース
 * @returns {(string | undefined)[]} message ids (undefined for a parse error) / 検出した messageId
 */
function runRule(code) {
  const linter = new Linter();
  return linter
    .verify(code, {
      files: ['**/*.js'],
      plugins: { local: { rules: { 'no-direct-blocked-write': rule } } },
      rules: { 'local/no-direct-blocked-write': 'error' },
      languageOptions: { parser: tsparser, ecmaVersion: 2022, sourceType: 'module' },
    })
    .map((m) => m.messageId);
}

describe('no-direct-blocked-write — reports a direct blocked write', () => {
  it.each([
    ['update', `prisma.task.update({ where: { id }, data: { status: 'blocked' } });`],
    ['updateMany', `tx.task.updateMany({ where: {}, data: { status: 'blocked' } });`],
    ['updateManyAndReturn', `db.task.updateManyAndReturn({ data: { status: 'blocked' } });`],
    ['create', `prisma.task.create({ data: { title, status: 'blocked' } });`],
    ['createMany array', `tx.task.createMany({ data: [{ title }, { status: 'blocked' }] });`],
    ['createManyAndReturn', `prisma.task.createManyAndReturn({ data: { status: 'blocked' } });`],
    ['upsert create', `prisma.task.upsert({ where, create: { status: 'blocked' }, update: {} });`],
    ['upsert update', `prisma.task.upsert({ where, create: {}, update: { status: 'blocked' } });`],
    ['nested client path', `ctx.db.task.update({ data: { status: 'blocked' } });`],
    ['computed member access', `prisma['task']['update']({ data: { ['status']: 'blocked' } });`],
    ['template literal', 'prisma.task.update({ data: { status: `blocked` } });'],
    ['ternary', `prisma.task.update({ data: { status: failed ? 'blocked' : 'todo' } });`],
    ['logical fallback', `prisma.task.update({ data: { status: next ?? 'blocked' } });`],
    ['spread', `prisma.task.update({ data: { ...base, ...(x && { status: 'blocked' }) } });`],
    ['set operation', `prisma.task.update({ data: { status: { set: 'blocked' } } });`],
    ['as const', `prisma.task.update({ data: { status: 'blocked' as const } });`],
    ['satisfies', `prisma.task.update({ data: { status: 'blocked' } satisfies Input });`],
    ['non-null', `const s = 'blocked'; prisma.task.update({ data: { status: s! } });`],
  ])('%s', (_label, code) => {
    expect(runRule(code)).toEqual(['directBlockedWrite']);
  });

  it.each([
    ['const data', `const data = { status: 'blocked' }; prisma.task.update({ where, data });`],
    ['whole argument', `const args = { data: { status: 'blocked' } }; prisma.task.update(args);`],
    ['spread of a local', `const x = { status: 'blocked' }; tx.task.update({ data: { ...x } });`],
    ['property assignment', `const data = {}; data.status = 'blocked'; tx.task.update({ data });`],
    ['element assignment', `const d = {}; d['status'] = 'blocked'; tx.task.update({ data: d });`],
    ['reassignment', `let data; data = { status: 'blocked' }; prisma.task.update({ data });`],
    ['local status', `const status = 'blocked'; prisma.task.update({ data: { status } });`],
    [
      'reassigned status',
      `let s = 'todo'; s = 'blocked'; tx.task.update({ data: { status: s } });`,
    ],
    [
      'Object.assign into a local',
      `const data = {}; Object.assign(data, { status: 'blocked' }); tx.task.update({ data });`,
    ],
    ['Object.assign result', `tx.task.update({ data: Object.assign({}, { status: 'blocked' }) });`],
    ['delegate variable', `const d = prisma.task; d.update({ data: { status: 'blocked' } });`],
    [
      'outer scope local',
      `const data = { status: 'blocked' }; async function f() { await tx.task.update({ data }); }`,
    ],
    [
      'declared after the function that uses it',
      `function f() { prisma.task.update({ data }); } const data = { status: 'blocked' };`,
    ],
    [
      'assigned after the call site',
      `const d = {}; const f = () => tx.task.update({ data: d }); d.status = 'blocked';`,
    ],
    ['nested assignment', `const a = { data: {} }; a.data.status = 'blocked'; tx.task.update(a);`],
    [
      'self-referencing reassignment',
      `let data = { status: 'blocked' }; data = { ...data }; prisma.task.update({ data });`,
    ],
  ])('follows a same-file variable: %s', (_label, code) => {
    expect(runRule(code)).toEqual(['directBlockedWrite']);
  });

  const S = `const S = { DONE: 'done', BLOCKED: 'blocked' };`;
  const write = (status) => `prisma.task.update({ data: { status: ${status} } });`;

  it.each([
    ['dot access', `${S} ${write('S.BLOCKED')}`],
    ['bracket access', `${S} ${write(`S['BLOCKED']`)}`],
    ['optional access', `${S} ${write('S?.BLOCKED')}`],
    ['dynamic key', `${S} ${write('S[kind]')}`],
    ['through an alias', `${S} const a = S; ${write('a.BLOCKED')}`],
    ['as const object', `const C = { H: 'blocked' } as const; ${write('C.H')}`],
    ['frozen object', `const C = Object.freeze({ H: 'blocked' }); ${write('C.H')}`],
    ['nested read', `const C = { h: { status: 'blocked' } }; ${write('C.h.status')}`],
    ['property set later', `const s = {}; s.v = 'blocked'; ${write('s.v')}`],
    ['array index', `const A = ['todo', 'blocked']; ${write('A[1]')}`],
    ['spread array index', `const A = ['blocked']; const B = [...A]; ${write('B[0]')}`],
    ['enum member', `enum E { Done = 'done', Hold = 'blocked' } ${write('E.Hold')}`],
    ['static class member', `class C { static H = 'blocked' } ${write('C.H')}`],
    ['payload member', `const a = { data: { status: 'blocked' } }; tx.task.update(a.data && a);`],
    [
      'payload read from an object',
      `const a = { data: { status: 'blocked' } }; tx.task.update({ data: a.data });`,
    ],
    ['payload array element', `const r = [{ status: 'blocked' }]; tx.task.update({ data: r[0] });`],
    [
      'delegate held in an object',
      `const m = { d: prisma.task }; m.d.update({ data: { status: 'blocked' } });`,
    ],
  ])('follows a member read of a same-file declaration: %s', (_label, code) => {
    expect(runRule(code)).toEqual(['directBlockedWrite']);
  });

  it.each([
    ['another member', `${S} ${write('S.DONE')}`],
    ['another index', `const A = ['todo', 'blocked']; ${write('A[0]')}`],
    ['another enum member', `enum E { Done = 'done', Hold = 'blocked' } ${write('E.Done')}`],
    ['a missing member', `${S} ${write('S.MISSING')}`],
    ['a parameter member', `function f(o) { ${write('o.status')} }`],
    ['an imported member', `import { S } from './x'; ${write('S.BLOCKED')}`],
    ['a read result member', `const row = await db.find(); ${write('row.status')}`],
    ['a request member', `function f(req) { const b = req.body; ${write('b.status')} }`],
    ['a self-walking variable', `let n = root; n = n.next; n = n.prev; ${write('n.value')}`],
  ])('does not report a member read of %s', (_label, code) => {
    expect(runRule(code)).toEqual([]);
  });

  it('reports every writing call, once per call', () => {
    const code = `prisma.task.update({ data: { status: 'blocked' } });
prisma.task.upsert({ create: { status: 'blocked' }, update: { status: 'blocked' } });`;
    expect(runRule(code)).toEqual(['directBlockedWrite', 'directBlockedWrite']);
  });
});

describe('no-direct-blocked-write — reports the removed reason-less writer', () => {
  it.each([
    ['import', `import { writeBlockedTask } from './blocked-task-write';`, 1],
    ['aliased import', `import { writeBlockedTask as w } from './blocked-task-write';`, 1],
    ['re-export', `export { writeBlockedTask } from './blocked-task-write';`, 1],
    ['bare call', `await writeBlockedTask(prisma, taskId);`, 1],
    ['member call', `await holds.writeBlockedTask(prisma, taskId);`, 1],
    ['await import destructure', `const { writeBlockedTask: w } = await import('./x');`, 1],
    ['import and call', `import { writeBlockedTask } from './x'; writeBlockedTask(db, 1);`, 2],
  ])('%s', (_label, code, count) => {
    expect(runRule(code)).toEqual(Array(count).fill('legacyWriter'));
  });
});

describe('no-direct-blocked-write — leaves everything else alone', () => {
  it.each([
    ['a where filter', `prisma.task.findMany({ where: { status: 'blocked' } });`],
    ['a conditional update', `tx.task.update({ where: { status: 'blocked' }, data: {} });`],
    ['a count', `prisma.task.count({ where: { status: 'blocked' } });`],
    ['a broadcast payload', `broadcast('task', { status: 'blocked' });`],
    ['another model', `prisma.agentSession.update({ data: { status: 'blocked' } });`],
    ['the aggregate writer', `writeBlockedTaskWithReason(prisma, { taskId, cause, reason });`],
    ['a comment', `// prisma.task.update({ data: { status: 'blocked' } })`],
    ['another status', `prisma.task.update({ data: { status: 'done' } });`],
    ['an empty call', `prisma.task.update();`],
    ['an empty payload', `prisma.task.createMany({ data: [] });`],
    ['a parameter value', `function f(status) { prisma.task.update({ data: { status } }); }`],
    ['a parameter payload', `function f(data) { prisma.task.update({ data }); }`],
    ['an imported value', `import { s } from './x'; prisma.task.update({ data: { status: s } });`],
    ['a function result', `prisma.task.update({ data: { status: nextStatus('blocked') } });`],
    ['a comparison', `prisma.task.update({ data: { paused: status === 'blocked' } });`],
    [
      'a compared status',
      `prisma.task.update({ data: { status: s === 'blocked' ? 'todo' : 'done' } });`,
    ],
    [
      'a shadowing parameter',
      `const data = { status: 'blocked' }; function f(data) { prisma.task.update({ data }); }`,
    ],
    [
      'a local used only as a filter',
      `const where = { status: 'blocked' }; prisma.task.updateMany({ where, data: {} });`,
    ],
    ['a variable cycle', `let a = b; let b = a; prisma.task.update({ data: a });`],
    [
      'a mock module key',
      `mock.module('./x', () => ({ writeBlockedTask: mock(async () => {}) }));`,
    ],
    [
      'a local mock of the same name',
      `const writeBlockedTask = mock(); db = { writeBlockedTask };`,
    ],
    ['defining a function of that name', `export async function writeBlockedTask() {}`],
  ])('%s', (_label, code) => {
    expect(runRule(code)).toEqual([]);
  });
});

describe('no-direct-blocked-write — wiring in eslint.config.mjs', () => {
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const source = `prisma.task.update({ where: { id: 1 }, data: { status: 'blocked' } });\n`;

  it.each([
    ['a product service', 'services/workflow/some-new-writer.ts', 1],
    ['a route', 'routes/tasks/some-new-route.ts', 1],
    ['a script', 'scripts/some-new-script.ts', 1],
    ['the aggregate writer module', 'services/workflow/blocked-task-write.ts', 0],
    ['a test file', 'services/workflow/some-new-writer.test.ts', 0],
    ['a tests directory file', 'tests/some-new-writer.ts', 0],
  ])(
    '%s',
    async (_label, filePath, count) => {
      const [result] = await new ESLint({ cwd }).lintText(source, { filePath });
      const hits = result.messages.filter((m) => m.ruleId === 'local/no-direct-blocked-write');
      expect(hits).toHaveLength(count);
      expect(hits.every((m) => m.severity === 2)).toBe(true);
    },
    60_000,
  );
});
