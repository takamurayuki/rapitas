/**
 * no-direct-blocked-write
 *
 * Detects a Task write that can store `status: 'blocked'` outside the aggregate writer
 * (`services/workflow/blocked-task-write.ts`, exempted in eslint.config.mjs), and any use of the
 * removed reason-less `writeBlockedTask`. Only that writer records why a task was stopped on a
 * WorkflowTransition row; a direct write leaves a hold nobody can explain (task 1597).
 *
 * Checks the `data` / `create` / `update` of `<x>.task.<write method>()`, following declarations
 * in the same file: variables (initializer, reassignment, property assignment, `Object.assign`),
 * member reads of them, enum members and static class fields. `where` is never inspected.
 * The tracing itself lives in `no-direct-blocked-write-trace.mjs`.
 *
 * NOT covered (fail-open by design — a guardrail, not a proof):
 * - values from a parameter, an import, a destructured binding or a function return
 * - instance fields read through `this`, and writes through a computed key (`data[k] = ...`)
 * - nested relation writes (`prisma.theme.update({ data: { tasks: ... } })`)
 * - a delegate obtained by destructuring (`const { task } = prisma`)
 * - raw SQL, and values assembled with `push` and similar mutations
 * - test files, which set up blocked rows and assert on mocked writes (turned off in config)
 */

import { reaches, staticName, unwrap } from './no-direct-blocked-write-trace.mjs';

/** Prisma methods on a model delegate that store field values. */
const WRITE_METHODS = new Set([
  'create',
  'createMany',
  'createManyAndReturn',
  'update',
  'updateMany',
  'updateManyAndReturn',
  'upsert',
]);

/** Where `'blocked'` would sit inside the first argument of a write call. */
const BLOCKED_PATHS = [
  ['data', 'status'],
  ['create', 'status'],
  ['update', 'status'],
];

const LEGACY_WRITER = 'writeBlockedTask';

/** Whether an expression is literally the string 'blocked'. */
function isBlockedLiteral(node) {
  if (node.type === 'Literal') return node.value === 'blocked';
  return (
    node.type === 'TemplateLiteral' &&
    node.expressions.length === 0 &&
    node.quasis[0].value.cooked === 'blocked'
  );
}

/** Whether an expression is literally `<x>.task`, the Task model delegate. */
function isTaskMember(node) {
  const target = unwrap(node);
  return (
    target.type === 'MemberExpression' && staticName(target.property, target.computed) === 'task'
  );
}

/** @type {import('eslint').Rule.RuleModule} */
const rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        "Disallow writing Task.status = 'blocked' outside services/workflow/blocked-task-write.ts — use writeBlockedTaskWithReason so every hold records its reason",
      recommended: true,
    },
    messages: {
      directBlockedWrite:
        "Task の status に 'blocked' を直接書いています。停止理由が WorkflowTransition に残りません。services/workflow/blocked-task-write.ts の writeBlockedTaskWithReason()（トランザクション内では writeBlockedTaskWithReasonInTx()）に置き換えて、cause と reason を渡してください。",
      legacyWriter:
        '理由を残さない旧形 writeBlockedTask は削除されました。writeBlockedTaskWithReason() に置き換えて、cause と reason を渡してください。',
    },
    schema: [],
    fixable: null,
  },

  /**
   * Creates the rule visitor.
   *
   * @param {import('eslint').Rule.RuleContext} context - ESLint rule context
   * @returns {import('eslint').Rule.RuleListener} AST visitor
   */
  create(context) {
    const reportLegacy = (node) => context.report({ node, messageId: 'legacyWriter' });

    return {
      ImportSpecifier(node) {
        if (staticName(node.imported, false) === LEGACY_WRITER) reportLegacy(node);
      },
      ExportSpecifier(node) {
        if (node.parent.source && staticName(node.local, false) === LEGACY_WRITER) {
          reportLegacy(node);
        }
      },
      // `const { writeBlockedTask } = await import(...)`
      'VariableDeclarator > ObjectPattern > Property'(node) {
        const init = node.parent.parent.init;
        if (init?.type !== 'AwaitExpression' || init.argument.type !== 'ImportExpression') return;
        if (staticName(node.key, node.computed) === LEGACY_WRITER) reportLegacy(node);
      },
      CallExpression(node) {
        const callee = unwrap(node.callee);
        const isMember = callee.type === 'MemberExpression';
        const name = isMember
          ? staticName(callee.property, callee.computed)
          : staticName(callee, false);
        if (name === LEGACY_WRITER) return reportLegacy(node);

        if (!isMember || !WRITE_METHODS.has(name)) return;
        if (!reaches(context, callee.object, [], isTaskMember)) return;
        const [argument] = node.arguments;
        if (BLOCKED_PATHS.some((path) => reaches(context, argument, path, isBlockedLiteral))) {
          context.report({ node, messageId: 'directBlockedWrite' });
        }
      },
    };
  },
};

export default rule;
