/**
 * screen-deletion-rules.test
 *
 * Boundaries of the deletion-only check (#2299): matching routes against patterns, reading
 * next.config, and a diff that does not say where it was read.
 */
import { describe, it, expect, mock } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createResultDb } from './screen-mock-result.test-helpers';
import { appRouteOf, patternsOverlap } from './screen-route-rules';
import { mayServeRoute, readRoutingSources } from './screen-next-config-rules';

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const db = createResultDb({ chosenMock: false });
mock.module('../../../config', () => ({ prisma: db.prisma, createLogger: () => logger }));
mock.module('../../../config/database', () => ({ prisma: db.prisma }));
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../workflow-file-utils', () => ({
  readWorkflowFile: async () => '',
  writeWorkflowFile: async () => {},
}));
mock.module('../../communication/notification-service', () => ({
  createNotification: async () => ({}),
  notifyIntakeQuestionPending: async () => ({}),
}));
// A diff with a screen file but no `dir` and `base`, as older stand-ins return it.
mock.module('./screen-diff-check', () => ({
  checkScreenDiff: async () => ({
    kind: 'screen',
    files: ['rapitas-frontend/src/app/demo/page.tsx'],
  }),
}));

const { gateScreenMockResult } = await import('./screen-mock-result-question');

const routeOf = (folders: string) => {
  const route = appRouteOf(folders.split('/').filter(Boolean), 'remaining');
  if (!route || route === 'private') throw new Error(`unreadable: ${folders}`);
  return route;
};
const overlaps = (a: string, b: string) => patternsOverlap(routeOf(a), routeOf(b));

describe('matching the folders of two routes', () => {
  it.each([
    ['tasks/[id]', 'tasks/new', true],
    ['tasks/new', 'tasks/[id]', true],
    ['tasks/[id]', 'tasks', false],
    ['docs/[...slug]', 'docs', false],
    ['docs/[[...slug]]', 'docs', true],
    ['docs/a/b', 'docs/[...slug]', true],
    ['[...slug]', 'demo/today-progress', true],
    ['', '[x]', false],
    ['Demo/Page', 'demo/PAGE', true],
    ['%5Fdemo', '%5Fdemo', true],
    ['%5Fdemo', 'demo', false],
  ])('overlaps dynamic and static segments: %s with %s', (a, b, expected) => {
    expect(overlaps(a, b)).toBe(expected);
  });

  it('drops groups and slots, and reads private folders by side', () => {
    expect(appRouteOf(['(g)', '@slot', 'a'], 'remaining')).toEqual(appRouteOf(['a'], 'remaining'));
    expect(appRouteOf(['_c', 'a'], 'remaining')).toBe('private');
    expect(appRouteOf(['@slot'], 'deleted')).toBeNull();
    expect(appRouteOf(['_c'], 'deleted')).toBeNull();
  });

  it.each(['(.)photo', '(..)photo', 'a[id]', 'a{b}', 'a%20b', '%5fdemo', '%2F', '100%'])(
    'cannot interpret the folder %s',
    (folder) => {
      expect(appRouteOf([folder], 'deleted')).toBeNull();
      expect(appRouteOf([folder], 'remaining')).toBeNull();
    },
  );
});

describe('whether a value of next.config may serve a removed route', () => {
  it.each([
    ['/triage', ['/triage'], true],
    ['/Triage/x', ['/triage'], true],
    ['/%5fdemo', ['/_demo'], true],
    ['/anything', ['/[slug]'], true],
    ['/:path*', ['/triage'], true],
    ['/(.*)', ['/triage'], true],
    ['/post-:id', ['/triage'], true],
    ['/a*', ['/triage'], true],
    ['/a+', ['/triage'], true],
    ['/a?x=1', ['/triage'], true],
    ['/[x]', ['/triage'], true],
    ['/{triage}', ['/triage'], true],
    ['/tri%61ge', ['/triage'], true],
    ['relative', ['/triage'], true],
    ['/spec-generator', ['/triage'], false],
    ['/__rapitas_api/:path*', ['/triage'], false],
    ['/old/:id?', ['/triage'], false],
    ['/triage-old', ['/triage'], false],
    ['/', ['/triage'], false],
    ['/archive#section?', ['/triage'], true],
    ['/archive#tab[0]', ['/triage'], true],
    ['/archive#section(1)', ['/triage'], true],
    ['/archive#item+detail', ['/triage'], true],
    ['/archive#all*', ['/triage'], true],
    ['/archive#plain', ['/triage'], true],
    ['/archive/x#y', ['/triage'], false],
  ])('%s against %p is %p', (value, routes, expected) => {
    expect(mayServeRoute(value, routes)).toBe(expected);
  });
});

describe('reading next.config', () => {
  const read = (body: string) => readRoutingSources('next.config.ts', body);
  const config = (entry: string) => `const c = { ${entry} };\nexport default c;`;

  it('reads the real next.config.ts', () => {
    const file = join(import.meta.dir, '../../../../rapitas-frontend/next.config.ts');
    expect(readRoutingSources('next.config.ts', readFileSync(file, 'utf8'))).toEqual([
      '/__rapitas_api/:path*',
      '/claude-md-generator',
      '/spec-generator',
    ]);
  });

  it('reads a literal export, both branches of a spread and rewrite groups', () => {
    const rule = (s: string) => `[{ source: '${s}', destination: 'https://example.com/x' }]`;
    expect(
      read(
        `export default { ...(a ? { redirects: () => ${rule('/a')} } : {}), rewrites: async () => ({ fallback: ${rule('/b')} }) };`,
      ),
    ).toEqual(['/a', '/b']);
  });

  it('reads a config without routing', () => {
    expect(read(config('agentRules: false'))).toEqual([]);
  });

  it.each([
    ['a variable', config('redirects: async () => list')],
    ['a shorthand', config('redirects')],
    ['a later assignment', `${config('a: 1')}\nc.redirects = x;`],
    ['a template substitution', config('redirects: () => [{ source: `/${x}`, destination: "/" }]')],
    ['a syntax error', config('redirects: (')],
    ['a spread of a variable', config('...extra')],
    ['a spread element', config('redirects: () => [...list]')],
    ['a wrapped export', 'export default withPlugin({});'],
    ['a CommonJS export', 'module.exports = {};'],
    ['a statement before return', config('redirects() { const a = 1; return []; }')],
    ['a computed key', config('[key]: 1')],
    ['page extensions', config("pageExtensions: ['tsx', 'md']")],
    ['page extensions from a variable', config('pageExtensions: extensions')],
    ['page extensions as a shorthand', config('pageExtensions')],
    ['page extensions under a quoted key', config("'pageExtensions': ['md']")],
    ['page extensions from a spread', config("...(a && { pageExtensions: ['md'] })")],
    ['page extensions from a getter', config("get pageExtensions() { return ['md']; }")],
  ])('refuses a config it cannot read: %s', (_name, body) => {
    expect(read(body)).toBeNull();
  });
});

describe('a diff that does not say where it was read', () => {
  it('asks when the diff carries no directory', async () => {
    // Without an image the gate holds, which is the path a skipped deletion never takes.
    expect(await gateScreenMockResult({ taskId: 1919 })).toBe('held');
    expect(db.rows.map((r) => r.cause)).toEqual(['screen_result_capture_missing']);
  });
});
