/**
 * no-direct-blocked-write-trace
 *
 * Same-file value tracing for `no-direct-blocked-write`: whether an expression can hold a wanted
 * value at a property path, following declarations in the linted file. It is not a rule itself
 * and knows nothing about Prisma or which values are forbidden.
 */

/** Wrappers that do not change the value they hold. */
const TRANSPARENT = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSTypeAssertion',
  'ChainExpression',
]);

/**
 * Cap on distinct paths followed per variable. A walk such as `n = n.next` grows the path on
 * every step, so remembering visited paths alone would never terminate.
 */
const MAX_PATHS_PER_VARIABLE = 32;

/**
 * Resolves a static property key / member name.
 *
 * @param {object} node - Key or property node / キーまたはプロパティのノード
 * @param {boolean} computed - Whether it was written with brackets / 角括弧で書かれたか
 * @returns {string | null} the name, or null when not static / 静的に解決できない場合は null
 */
export function staticName(node, computed) {
  if (!node) return null;
  if (node.type === 'Literal') return String(node.value);
  return !computed && node.type === 'Identifier' ? node.name : null;
}

/**
 * Strips TypeScript and optional-chain wrappers.
 *
 * @param {object} node - Expression / 式
 * @returns {object} the wrapped expression / 中身の式
 */
export function unwrap(node) {
  let current = node;
  while (current && TRANSPARENT.has(current.type)) current = current.expression;
  return current;
}

/** The name of `Object.<name>(...)`, or null for any other node. */
function objectMethod(node) {
  const { type, callee } = node ?? {};
  if (type !== 'CallExpression' || callee.type !== 'MemberExpression') return null;
  if (callee.object.type !== 'Identifier' || callee.object.name !== 'Object') return null;
  return staticName(callee.property, callee.computed);
}

/** Whether a definition is one this module can read: a plain variable, an enum or a class. */
function isFollowable(def) {
  if (def.type === 'Variable') return def.node.id.type === 'Identifier';
  return def.type === 'TSEnumName' || def.type === 'ClassName';
}

/**
 * Finds the same-file declaration an identifier refers to.
 * Parameters, imports and destructured bindings are not followed.
 *
 * @param {import('eslint').Rule.RuleContext} context - ESLint rule context
 * @param {object} identifier - Identifier node / 識別子ノード
 * @returns {import('eslint').Scope.Variable | null} the variable / 追える変数
 */
function localVariable(context, identifier) {
  for (let s = context.sourceCode.getScope(identifier); s; s = s.upper) {
    const variable = s.set.get(identifier.name);
    if (variable) return variable.defs.some(isFollowable) ? variable : null;
  }
  return null;
}

/** Enum members and static class fields, which are stored by the declaration itself. */
function declaredMembers(def) {
  let members = [];
  if (def.type === 'TSEnumName') members = def.node.body?.members ?? def.node.members ?? [];
  if (def.type === 'ClassName') members = def.node.body.body.filter((member) => member.static);
  return members.flatMap((member) => {
    // NOTE: `computed` is read only on class fields; reading it on an enum member is deprecated.
    const computed = member.type === 'PropertyDefinition' && member.computed;
    const name = staticName(member.id ?? member.key, computed);
    const value = member.initializer ?? member.value;
    return name !== null && value ? [{ chain: [name], value }] : [];
  });
}

/**
 * Every expression that flows into a variable, with the property chain it is stored under
 * (`[]` for the declaration or a reassignment, `['status']` for `v.status = x`).
 *
 * @param {import('eslint').Scope.Variable} variable - Local variable / ローカル変数
 * @returns {{ chain: string[], value: object }[]} stored values / 格納される値
 */
function storedValues(variable) {
  const stored = variable.defs.flatMap(declaredMembers);
  for (const { identifier, writeExpr } of variable.references) {
    const parent = identifier.parent;
    const direct =
      (parent?.type === 'VariableDeclarator' && parent.id === identifier) ||
      (parent?.type === 'AssignmentExpression' && parent.left === identifier);
    if (writeExpr && direct) stored.push({ chain: [], value: writeExpr });

    let target = identifier;
    const chain = [];
    while (target.parent?.type === 'MemberExpression' && target.parent.object === target) {
      const name = staticName(target.parent.property, target.parent.computed);
      if (name === null) break;
      chain.push(name);
      target = target.parent;
    }
    const user = target.parent;
    if (user?.type === 'AssignmentExpression' && user.left === target && chain.length > 0) {
      stored.push({ chain, value: user.right });
    } else if (objectMethod(user) === 'assign' && user.arguments[0] === target) {
      for (const value of user.arguments.slice(1)) stored.push({ chain, value });
    }
  }
  return stored;
}

/**
 * Whether `node` can hold, at `path`, an expression accepted by `isWanted`. A null path segment
 * stands for a key that is only known at runtime and matches any property. Arrays are transparent
 * unless the path names an index (so createMany rows are all checked), and a `{ set: ... }`
 * operation counts as the value it sets.
 *
 * @param {import('eslint').Rule.RuleContext} context - ESLint rule context
 * @param {object} node - Expression / 式
 * @param {(string | null)[]} path - Remaining keys down to the value / 値までの残りのキー
 * @param {(node: object) => boolean} isWanted - Accepts the sought expression / 探す式の判定
 * @param {Map<object, Set<string>>} [seen] - Visited variable and path pairs / 訪問済み
 * @returns {boolean} true when such a value can reach it / 値が入り得る
 */
export function reaches(context, node, path, isWanted, seen = new Map()) {
  if (!node) return false;
  if (path.length === 0 && isWanted(node)) return true;
  const next = (child, rest = path) => reaches(context, child, rest, isWanted, seen);
  if (TRANSPARENT.has(node.type)) return next(node.expression);

  switch (node.type) {
    case 'ConditionalExpression':
      return next(node.consequent) || next(node.alternate);
    case 'LogicalExpression':
      return next(node.left) || next(node.right);
    case 'AssignmentExpression':
      return next(node.right);
    case 'SequenceExpression':
      return next(node.expressions.at(-1));
    case 'SpreadElement':
      return next(node.argument);
    case 'MemberExpression':
      return next(node.object, [staticName(node.property, node.computed), ...path]);
    case 'ArrayExpression': {
      const [key] = path;
      if (key !== null && !/^\d+$/.test(key ?? '')) {
        return node.elements.some((element) => next(element));
      }
      // A spread shifts positions, so any element may then sit at the index.
      const exact = key !== null && !node.elements.some((e) => e?.type === 'SpreadElement');
      const picked = exact ? [node.elements[Number(key)]] : node.elements;
      return picked.some((element) =>
        element?.type === 'SpreadElement' ? next(element) : next(element, path.slice(1)),
      );
    }
    case 'CallExpression': {
      const method = objectMethod(node);
      if (method === 'freeze') return next(node.arguments[0]);
      return method === 'assign' && node.arguments.some((argument) => next(argument));
    }
    case 'ObjectExpression': {
      const key = path.length ? path[0] : 'set';
      return node.properties.some((property) => {
        if (property.type === 'SpreadElement') return next(property.argument);
        if (key !== null && staticName(property.key, property.computed) !== key) return false;
        return next(property.value, path.slice(1));
      });
    }
    case 'Identifier': {
      const variable = localVariable(context, node);
      if (!variable) return false;
      const visited = seen.get(variable) ?? new Set();
      const state = JSON.stringify(path);
      if (visited.has(state) || visited.size >= MAX_PATHS_PER_VARIABLE) return false;
      seen.set(variable, visited.add(state));
      return storedValues(variable).some(({ chain, value }) => {
        // `v.status.set = x` stores the value at `status`, like `{ status: { set: x } }`.
        const target = chain.at(-1) === 'set' ? chain.slice(0, -1) : chain;
        if (target.length > path.length) return false;
        const under = target.every((key, i) => path[i] === null || path[i] === key);
        return under && next(value, path.slice(target.length));
      });
    }
    default:
      return false;
  }
}
