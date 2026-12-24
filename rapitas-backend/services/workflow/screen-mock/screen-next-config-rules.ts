/**
 * screen-next-config-rules
 *
 * Reads the paths that `redirects` and `rewrites` of a next.config name, from its syntax tree and
 * without running it (#2299). Anything outside the plain forms is unreadable, and so is a config
 * that sets `pageExtensions`. `headers` is not read: its `/:path*` would match every route. Not
 * responsible for matching the paths.
 */
import ts from 'typescript';

/** Thrown on a form this module does not read. */
class Unreadable extends Error {}

const ROUTING = ['rewrites', 'redirects'];
// Changes which files are routes, so the files of the branch can no longer be read as such.
const REFUSED = 'pageExtensions';
const REWRITE_GROUPS = ['beforeFiles', 'afterFiles', 'fallback'];

const fail = (): never => {
  throw new Unreadable();
};

function unwrap(node: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
    ? unwrap(node.expression)
    : node;
}

const nameOf = (name: ts.PropertyName): string =>
  ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : fail();

/** The `name: value` pairs of an object literal that has nothing else in it. */
function plainEntries(node: ts.Expression): Array<[string, ts.Expression]> {
  const object = unwrap(node);
  if (!ts.isObjectLiteralExpression(object)) return fail();
  return object.properties.map((p) =>
    ts.isPropertyAssignment(p) ? [nameOf(p.name), p.initializer] : fail(),
  );
}

/** `source` and the same-origin `destination` of every element of one array literal. */
function arrayPaths(node: ts.Expression): string[] {
  const array = unwrap(node);
  if (!ts.isArrayLiteralExpression(array)) return fail();
  return array.elements.flatMap((element) => {
    const paths: string[] = [];
    const keys = new Set<string>();
    for (const [key, value] of plainEntries(element)) {
      if (key !== 'source' && key !== 'destination') continue;
      if (!ts.isStringLiteralLike(value)) return fail();
      keys.add(key);
      if (key === 'source') paths.push(value.text);
      // An external URL is not one of this app's routes.
      else if (value.text.startsWith('/')) paths.push(value.text.split(/[?#]/)[0]!);
    }
    return keys.size === 2 ? paths : fail();
  });
}

/** What a `rewrites` or `redirects` function returns directly. */
function returned(fn: ts.Node): ts.Expression {
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn) && !ts.isMethodDeclaration(fn))
    return fail();
  const body = fn.body;
  if (!body) return fail();
  if (!ts.isBlock(body)) return unwrap(body);
  const [only, ...rest] = body.statements;
  if (!only || rest.length > 0 || !ts.isReturnStatement(only) || !only.expression) return fail();
  return unwrap(only.expression);
}

function functionPaths(key: string, fn: ts.Node): string[] {
  const value = returned(fn);
  if (key === 'redirects' || ts.isArrayLiteralExpression(value)) return arrayPaths(value);
  return plainEntries(value).flatMap(([group, array]) =>
    REWRITE_GROUPS.includes(group) ? arrayPaths(array) : fail(),
  );
}

/** Paths of the config object, following the spreads whose content is written in place. */
function objectPaths(node: ts.Expression): string[] {
  const object = unwrap(node);
  if (!ts.isObjectLiteralExpression(object)) return fail();
  return object.properties.flatMap((property) => {
    if (ts.isSpreadAssignment(property)) {
      const spread = unwrap(property.expression);
      if (ts.isConditionalExpression(spread))
        return [...objectPaths(spread.whenTrue), ...objectPaths(spread.whenFalse)];
      if (
        ts.isBinaryExpression(spread) &&
        spread.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      )
        return objectPaths(spread.right);
      return objectPaths(spread);
    }
    if (ts.isShorthandPropertyAssignment(property))
      return [...ROUTING, REFUSED].includes(property.name.text) ? fail() : [];
    const key = nameOf(property.name!);
    if (key === REFUSED) return fail();
    if (!ROUTING.includes(key)) return [];
    return functionPaths(
      key,
      ts.isPropertyAssignment(property) ? unwrap(property.initializer) : property,
    );
  });
}

/** The object that `export default` names, refusing a constant that anything else touches. */
function exportedConfig(source: ts.SourceFile): ts.Expression {
  const exports = source.statements.filter(ts.isExportAssignment);
  if (exports.length !== 1 || exports[0]!.isExportEquals) return fail();
  const value = unwrap(exports[0]!.expression);
  if (!ts.isIdentifier(value)) return value;
  let uses = 0;
  const count = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === value.text) uses++;
    ts.forEachChild(node, count);
  };
  count(source);
  const declaration = source.statements
    .filter(ts.isVariableStatement)
    .filter((s) => s.declarationList.flags & ts.NodeFlags.Const)
    .flatMap((s) => [...s.declarationList.declarations])
    .find((d) => ts.isIdentifier(d.name) && d.name.text === value.text);
  // Two uses are the declaration and the export; a third could rewrite the object.
  return uses === 2 && declaration?.initializer ? declaration.initializer : fail();
}

/**
 * The paths named by the routing functions of a next.config.
 *
 * @param fileName - Name with its extension / 拡張子つきのファイル名
 * @param text - File content / 本文
 * @returns Every `source` and every `destination` starting with `/`, or null when the file cannot
 *   be read / 照合するパス。読めなければ null
 */
export function readRoutingSources(fileName: string, text: string): string[] | null {
  const { diagnostics } = ts.transpileModule(text, {
    fileName,
    reportDiagnostics: true,
    compilerOptions: { allowJs: true, module: ts.ModuleKind.ESNext },
  });
  if (diagnostics?.length) return null;
  try {
    const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
    return objectPaths(exportedConfig(source));
  } catch (err) {
    if (err instanceof Unreadable) return null;
    throw err;
  }
}
