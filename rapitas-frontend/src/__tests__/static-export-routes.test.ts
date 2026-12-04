// @vitest-environment node
/**
 * static-export-routes.test
 *
 * The distributed desktop build is a static export: there is no Next.js server,
 * so a route handler under src/app is silently absent and a relative /api/
 * request has nothing to answer it. This pins both at zero. Screens call the
 * backend through API_BASE_URL instead.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';

const SRC = path.resolve(__dirname, '..');
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const ROUTE_FILE = /^route\.[cm]?[jt]sx?$/;
const TEST_FILE = /\.(test|spec)\.[^/]+$|(^|\/)__tests__\//;

/** Every file under root, as forward-slash paths relative to it. */
function listFiles(root: string, prefix = ''): string[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).flatMap((name) => {
    const full = path.join(root, name);
    // NOTE: statSync follows links, so a linked file or directory cannot slip
    // past; recursive readdir treats links differently per OS and Node version.
    return fs.statSync(full).isDirectory()
      ? listFiles(full, `${prefix}${name}/`)
      : [`${prefix}${name}`];
  });
}

/** Route handlers under `<src>/app`, relative to src. */
function findRouteHandlers(src: string): string[] {
  return listFiles(path.join(src, 'app'))
    .filter((f) => ROUTE_FILE.test(path.posix.basename(f)))
    .map((f) => `app/${f}`);
}

/** Product files scanned for relative /api/ strings. */
function productFiles(src: string): string[] {
  return listFiles(src).filter((f) => SOURCE_FILE.test(f) && !TEST_FILE.test(f));
}

// NOTE: The AST rather than a text search, so comments are ignored while a URL
// held in a variable or handed to EventSource is still caught.
function findRelativeApiStrings(src: string): string[] {
  const found: string[] = [];
  for (const file of productFiles(src)) {
    // Every file is parsed: a raw-text prefilter would miss escaped spellings.
    const text = fs.readFileSync(path.join(src, file), 'utf8');
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const visit = (node: ts.Node): void => {
      const literal =
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node);
      if (literal && node.text.startsWith('/api/')) found.push(`${file}: ${node.text}`);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

const temps: string[] = [];
const fixture = (files: Record<string, string>): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'static-export-'));
  temps.push(root);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  return root;
};

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('the shipped tree', () => {
  it('has no route handler under src/app', () => {
    expect(findRouteHandlers(SRC)).toEqual([]);
  });

  it('has no src/app/api directory', () => {
    expect(fs.existsSync(path.join(SRC, 'app', 'api'))).toBe(false);
  });

  it('has no relative /api/ string outside tests', () => {
    // A scan that reads nothing would pass for the wrong reason.
    expect(productFiles(SRC).length).toBeGreaterThan(100);
    expect(findRelativeApiStrings(SRC)).toEqual([]);
  }, 60_000);
});

describe('the checks themselves', () => {
  it('reports route handlers of any script extension, at any depth', () => {
    const root = fixture({
      'app/route.ts': '',
      'app/a/b/route.tsx': '',
      'app/c/route.mjs': '',
      'app/c/router.ts': '',
      'app/c/page.tsx': '',
      'lib/route.ts': '',
    });
    expect(findRouteHandlers(root).sort()).toEqual([
      'app/a/b/route.tsx',
      'app/c/route.mjs',
      'app/route.ts',
    ]);
  });

  it('reports literals, variables and template heads', () => {
    const root = fixture({
      'a.ts': "fetch('/api/one');",
      'b.ts': 'const url = "/api/two"; new EventSource(url);',
      'c.tsx': 'export const c = (id: string) => fetch(`/api/three/${id}`);',
      'd.ts': 'export const d = `/api/four`;',
    });
    expect(findRelativeApiStrings(root).sort()).toEqual([
      'a.ts: /api/one',
      'b.ts: /api/two',
      'c.tsx: /api/three/',
      'd.ts: /api/four',
    ]);
  });

  it('reports an escaped spelling of the same string', () => {
    // Built from a lone backslash so no transform can decode the escapes here.
    const bs = String.fromCharCode(92);
    const files = {
      'a.ts': `fetch("${bs}x2fapi${bs}x2fone");`,
      'b.ts': `fetch('${bs}u002fapi/two');`,
      'c.ts': `export const c = (id: string) => fetch(\`${bs}/api${bs}/three/\${id}\`);`,
      'd.ts': `fetch('/a${bs}pi/four');`,
    };
    for (const text of Object.values(files)) expect(text).not.toContain('/api/');
    const root = fixture(files);
    expect(findRelativeApiStrings(root).sort()).toEqual([
      'a.ts: /api/one',
      'b.ts: /api/two',
      'c.ts: /api/three/',
      'd.ts: /api/four',
    ]);
  });

  it('ignores comments, tests and absolute backend URLs', () => {
    const root = fixture({
      'a.ts': "// fetch('/api/one')\n/** @example fetch('/api/two') */\nexport const a = 1;",
      'b.ts': 'export const b = (base: string) => fetch(`${base}/tasks`);',
      'c.ts': "export const c = 'http://localhost:3001/api/x';",
      'd.test.ts': "fetch('/api/in-test');",
      '__tests__/e.ts': "fetch('/api/in-test-dir');",
      'f.spec.tsx': "fetch('/api/in-spec');",
    });
    expect(findRelativeApiStrings(root)).toEqual([]);
  });

  it('follows a linked directory instead of skipping it', () => {
    const outside = fixture({ 'route.ts': '' });
    const root = fixture({ 'app/page.tsx': '' });
    // A junction needs no elevated rights on Windows; elsewhere the type is ignored.
    fs.symlinkSync(outside, path.join(root, 'app', 'linked'), 'junction');
    expect(findRouteHandlers(root)).toEqual(['app/linked/route.ts']);
  });

  // File symlinks need elevated rights on Windows; CI runs this on Linux.
  it.skipIf(process.platform === 'win32')('reports a route handler that is a file link', () => {
    const outside = fixture({ 'handler.ts': '' });
    const root = fixture({ 'app/a/page.tsx': '' });
    fs.symlinkSync(path.join(outside, 'handler.ts'), path.join(root, 'app', 'a', 'route.ts'));
    expect(findRouteHandlers(root)).toEqual(['app/a/route.ts']);
  });

  it('reports nothing for a tree with no app directory', () => {
    expect(findRouteHandlers(fixture({}))).toEqual([]);
  });
});
