/**
 * screen-mock-result-deletion.test
 *
 * A task that only removes screens is not asked to check the finished screen (#2299), over a real
 * git repository and through the production entries (gateScreenMockResult and the CLI gate).
 */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createResultDb } from './screen-mock-result.test-helpers';

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let db = createResultDb({ chosenMock: false });
const prisma = new Proxy(
  {},
  {
    get: (_t, key) =>
      key === 'agentExecutionConfig'
        ? { findUnique: async () => null }
        : db.prisma[key as keyof typeof db.prisma],
  },
);
mock.module('../../../config', () => ({ prisma, createLogger: () => logger }));
mock.module('../../../config/database', () => ({ prisma }));
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../../middleware/error-handler', () => ({
  ValidationError: class ValidationError extends Error {},
}));
mock.module('../workflow-file-utils', () => ({
  readWorkflowFile: async () => '# verify body',
  writeWorkflowFile: async () => {},
}));
mock.module('../../communication/notification-service', () => ({
  createNotification: async () => ({}),
  notifyIntakeQuestionPending: async () => ({}),
}));
// Reading under `denied` fails as an inaccessible folder does: existsSync says false, a stat throws.
const realFs = { ...(await import('node:fs')) };
let denied: string[] = [];
let failure = 'EACCES';
const isDenied = (path: unknown) => denied.some((d) => String(path).startsWith(join(dir, d)));
mock.module('node:fs', () => ({
  ...realFs,
  existsSync: (path: string) => !isDenied(path) && realFs.existsSync(path),
  lstatSync: (path: string) => {
    if (isDenied(path)) throw Object.assign(new Error(failure), { code: failure });
    return realFs.lstatSync(path);
  },
}));
// git only warns, and exits 0, when it cannot open a folder while listing untracked files.
const runner = { ...(await import('../../agents/verification/verify-command-runner')) };
let gitWarning = '';
let warnedCommand = 'ls-files -z --cached';
let listingOptions: Parameters<typeof runner.runCmd>[2];
mock.module('../../agents/verification/verify-command-runner', () => ({
  ...runner,
  runCmd: async (...args: Parameters<typeof runner.runCmd>) => {
    const [command, , options] = args;
    if (command.includes('ls-files -z --cached')) listingOptions = options;
    const result = await runner.runCmd(...args);
    return command.includes(warnedCommand)
      ? { ...result, stderr: result.stderr + gitWarning }
      : result;
  },
}));
// A temporary repository is never rapitas itself, so the decision is stubbed (scene 8 turns it off).
let isRapitas = true;
mock.module('./screen-mock-design-rules', () => ({
  isRapitasRepository: async () => isRapitas,
  mockRepositoryKey: async () => 'rapitas',
  readMockDesignRules: async () => ({ ok: false }),
}));

const { gateScreenMockResult } = await import('./screen-mock-result-question');
const { gateScreenMockBeforeCliPr } = await import('../workflow-cli-executor-screen-mock-gate');
const { PNG_SIGNATURE } = await import('./screen-mock-result-image');

const receipt = { taskId: 1919, executionId: null, evaluatedUpdatedAt: new Date(1), review: {} };
const gate = () => gateScreenMockResult({ taskId: 1919, completionReceipt: receipt as never });
const asked = () => db.rows.filter((r) => r.cause === 'screen_result_question');
const skipped = () => db.rows.filter((r) => r.cause === 'screen_result_skipped_deletion');
const routes = () => skipped().map((r) => JSON.parse(r.metadata).deletedRoutes as string[]);

const APP = 'rapitas-frontend/src/app';
const DEMO = `${APP}/demo/today-progress/page.tsx`;
const HEADER = 'rapitas-frontend/src/components/header/header.tsx';
const SAMPLE = 'rapitas-frontend/src/components/sample/Sample.tsx';
const CONFIG = 'rapitas-frontend/next.config.ts';

let dir: string;
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd: dir,
    stdio: 'pipe',
  });
const write = (file: string, body: string | Buffer = 'x') => {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), body);
};
const remove = (...files: string[]) => files.forEach((f) => rmSync(join(dir, f)));
/** Adds files to the base commit, so that the task branch starts with them. */
const inBase = (files: Record<string, string>) => {
  git('checkout', '-q', 'main');
  for (const [file, body] of Object.entries(files)) write(file, body);
  git('add', '-A', '--', 'rapitas-frontend');
  git('commit', '-q', '-m', 'more base');
  git('checkout', '-q', '-B', 'task');
};
const nextConfig = (entry: string) =>
  `const nextConfig = { ${entry} };\nexport default nextConfig;\n`;
const rule = (source: string, destination = '/elsewhere') =>
  `redirects: async () => [{ source: '${source}', destination: '${destination}' }]`;

beforeEach(() => {
  db = createResultDb({ chosenMock: false });
  isRapitas = true;
  denied = [];
  failure = 'EACCES';
  gitWarning = '';
  warnedCommand = 'ls-files -z --cached';
  dir = mkdtempSync(join(tmpdir(), 'screen-deletion-'));
  git('init', '-q', '-b', 'main');
  write('.gitignore', '.wf-screens/\n');
  write(`${APP}/page.tsx`);
  write(`${APP}/layout.tsx`);
  write(DEMO);
  write(`${APP}/triage/page.tsx`);
  write(`${APP}/triage/_components/Card.tsx`);
  write(`${APP}/tasks/[id]/page.tsx`);
  write(HEADER);
  write(SAMPLE);
  write('rapitas-frontend/messages/fragments/ja/58-triage.json', '{}');
  write('rapitas-frontend/messages/ja.json', '{}');
  write('rapitas-frontend/src/stores/decision-duration-store.ts');
  write(CONFIG, nextConfig('agentRules: false'));
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'task');
  db.state.worktreePath = dir;
  // Every case has a servable image, so `asked` is not confused with `held`.
  const png = Buffer.alloc(64, 1);
  PNG_SIGNATURE.copy(png);
  write('.wf-screens/result.png', png);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function expectPass(deleted: string[]) {
  expect(await gate()).toBe('pass');
  expect(asked()).toHaveLength(0);
  expect(routes()).toEqual([deleted]);
  expect(db.state.task.workflowStatus).toBe('verify_done');
}

async function expectAsked() {
  expect(await gate()).toBe('asked');
  expect(asked()).toHaveLength(1);
  expect(skipped()).toHaveLength(0);
}

const removeTriage = () => remove(`${APP}/triage/page.tsx`, `${APP}/triage/_components/Card.tsx`);

describe('gateScreenMockResult for a diff that only removes screens', () => {
  it('scene 1: deleting one page passes', async () => {
    remove(DEMO);
    await expectPass(['/demo/today-progress']);
    expect(skipped()[0]).toMatchObject({ fromStatus: 'verify_done', toStatus: 'verify_done' });
    expect(skipped()[0].actor).toBe('system');
  });

  it('scene 2: deleting a page with its components passes, committed too', async () => {
    removeTriage();
    git('commit', '-q', '-am', 'remove triage');
    await expectPass(['/triage']);
  });

  it('scene 3: a rewritten component still asks', async () => {
    remove(DEMO);
    write(HEADER, 'changed');
    await expectAsked();
  });

  it('scene 4: a remaining catch-all that serves the route still asks', async () => {
    inBase({ [`${APP}/[...slug]/page.tsx`]: 'x' });
    remove(DEMO);
    await expectAsked();
  });

  it('scene 5: deleting only a component outside app still asks', async () => {
    remove(SAMPLE);
    await expectAsked();
  });

  it('scene 5: a component deleted outside the removed folder still asks', async () => {
    remove(DEMO, SAMPLE);
    await expectAsked();
  });

  it('scene 6: a chosen mock still asks', async () => {
    db = createResultDb();
    db.state.worktreePath = dir;
    remove(DEMO);
    await expectAsked();
  });

  const page = (route: string) => `${APP}${route}/page.tsx`;

  it('scene 7a: the routing rapitas has today does not stop', async () => {
    const api = "source: '/__rapitas_api/:path*', destination: 'http://127.0.0.1:3001/:path*'";
    const spec = "source: '/claude-md-generator', destination: '/spec-generator'";
    inBase({
      [CONFIG]: nextConfig(
        `rewrites: async () => [{ ${api} }], redirects: async () => [{ ${spec} }]`,
      ),
    });
    removeTriage();
    await expectPass(['/triage']);
  });

  it.each([
    ['7b', '/triage', rule('/old', '/triage/:id?')],
    ['7c', '/demo/today-progress', rule('/:locale?/x')],
    ['7d', '/%5Fdemo', rule('/_demo')],
    ['7e', '/triage', "pageExtensions: ['tsx', 'md']"],
    ['7f', '/triage', 'redirects: async () => [{ source: from, destination: "/x" }]'],
    ['optional tab', '/demo/today-progress', rule('/old', '/demo/today-progress/:tab?')],
    ['optional locale', '', rule('/old', '/:locale?')],
    ['optional inner', '/docs/index', rule('/old', '/docs/:lang?/index')],
    ['source of the route', '/demo/today-progress', rule('/demo/:path*')],
    ['query', '/demo/today-progress', rule('/old', '/demo/today-progress?a=1')],
    ['fragment', '/triage', rule('/old', '/Triage#top')],
    ['encoded underscore', '/%5Fdemo', rule('/%5fdemo')],
    ['pattern first', '/triage', rule('/(.*)')],
    ['partly variable', '/triage', rule('/tri:rest')],
    ['hash then optional', '/triage', rule('/old', '/archive#section?')],
    ['hash only', '/triage', rule('/old', '/archive#plain')],
  ])('scene %s: a config that may serve the route asks', async (_name, route, entry) => {
    inBase({ [CONFIG]: nextConfig(entry), [page(route)]: 'x' });
    remove(page(route));
    await expectAsked();
  });

  it('scene 8: another repository still asks', async () => {
    isRapitas = false;
    remove(DEMO);
    await expectAsked();
  });

  it('scene 9: non-screen files removed or rewritten outside the folder pass', async () => {
    removeTriage();
    remove(
      'rapitas-frontend/messages/fragments/ja/58-triage.json',
      'rapitas-frontend/src/stores/decision-duration-store.ts',
    );
    write('rapitas-frontend/messages/ja.json', '{"a":1}');
    await expectPass(['/triage']);
  });
});

describe('boundaries of the deletion-only check', () => {
  it('asks when the root page is deleted', async () => {
    remove(`${APP}/page.tsx`);
    await expectAsked();
  });

  it('asks when a layout goes and a child page stays', async () => {
    const parent = [`${APP}/demo/page.tsx`, `${APP}/demo/layout.tsx`];
    inBase(Object.fromEntries(parent.map((file) => [file, 'x'])));
    remove(...parent);
    await expectAsked();
  });

  it('asks when a route group keeps the same route', async () => {
    inBase({ [`${APP}/(new)/demo/today-progress/page.tsx`]: 'x' });
    remove(DEMO);
    await expectAsked();
  });

  it('asks when a page is moved', async () => {
    mkdirSync(join(dir, APP, 'demo/today'), { recursive: true });
    git('mv', DEMO, `${APP}/demo/today/page.tsx`);
    await expectAsked();
  });

  it('asks when the deleted file is still on disk', async () => {
    git('rm', '-q', '--cached', DEMO);
    await expectAsked();
  });

  it('asks when the next config cannot be read', async () => {
    inBase({ [CONFIG]: nextConfig('redirects: async () => list') });
    remove(DEMO);
    await expectAsked();
  });

  it('keeps an open question', async () => {
    write(HEADER, 'changed');
    expect(await gate()).toBe('asked');
    git('checkout', '-q', '--', HEADER);
    remove(DEMO);
    expect(await gate()).toBe('asked');
    expect(skipped()).toHaveLength(0);
  });

  it('two gate calls record once', async () => {
    remove(DEMO);
    expect(await Promise.all([gate(), gate()])).toEqual(['pass', 'pass']);
    expect(skipped()).toHaveLength(1);
  });

  it('records again when the routes change', async () => {
    remove(DEMO);
    await gate();
    removeTriage();
    expect(await gate()).toBe('pass');
    expect(routes()).toEqual([['/demo/today-progress'], ['/demo/today-progress', '/triage']]);
  });

  it('fails without a PR when the row cannot be written', async () => {
    remove(DEMO);
    db.prisma.workflowTransition.create = async () => {
      throw new Error('db down');
    };
    await expect(gate()).rejects.toThrow('db down');
    expect(db.state.task.workflowStatus).toBe('verify_done');
  });

  it('CLI gate stops when the config may serve the route', async () => {
    db.state.task.workflowStatus = 'in_progress';
    inBase({ [CONFIG]: nextConfig(rule('/old', '/archive#section?')) });
    remove(DEMO);
    expect(await gateScreenMockBeforeCliPr(1919, receipt as never, 'in_progress')).toBe(
      'awaiting_question',
    );
    expect(skipped()).toHaveLength(0);
  });

  it('CLI gate goes on for a deletion-only diff', async () => {
    db.state.task.workflowStatus = 'in_progress';
    // Routing that cannot serve the removed route, so the config is judged on this path too.
    inBase({ [CONFIG]: nextConfig(rule('/old', '/elsewhere')) });
    remove(DEMO);
    expect(await gateScreenMockBeforeCliPr(1919, receipt as never, 'in_progress')).toBeNull();
    expect(routes()).toEqual([['/demo/today-progress']]);
  });

  it('does not skip when no page was deleted', async () => {
    const { checkScreenDeletion } = await import('./screen-deletion-check');
    expect(await checkScreenDeletion({ dir, base: 'main', files: [] })).toBeNull();
  });

  it('asks from a subdirectory', async () => {
    const { checkScreenDeletion } = await import('./screen-deletion-check');
    remove(DEMO);
    const sub = join(dir, 'rapitas-frontend');
    expect(await checkScreenDeletion({ dir: sub, base: 'main', files: [DEMO] })).toBeNull();
  });

  it('asks when git fails', async () => {
    const { checkScreenDeletion } = await import('./screen-deletion-check');
    remove(DEMO);
    const input = { dir, base: 'no-such-base', files: [DEMO] };
    expect(await checkScreenDeletion(input)).toBeNull();
    expect(await checkScreenDeletion({ ...input, base: 'main' })).toEqual(['/demo/today-progress']);
  });
});

describe('pageExtensions can add routes this check does not count', () => {
  const withMd = "pageExtensions: ['tsx', 'md']";
  const page = `${APP}/demo/page.tsx`;
  const layout = `${APP}/demo/layout.tsx`;
  // A folder whose only child page has the extra extension.
  const solo = [`${APP}/solo/page.tsx`, `${APP}/solo/layout.tsx`];
  it.each([
    ['a catch-all', withMd, `${APP}/[...slug]/page.md`, [page]],
    ['a route group', withMd, `${APP}/(other)/demo/page.md`, [page]],
    ['an optional catch-all', withMd, `${APP}/[[...slug]]/page.md`, [`${APP}/page.tsx`]],
    ['a child page under a removed layout', withMd, `${APP}/solo/child/page.md`, solo],
    ['a variable', 'pageExtensions: extensions', `${APP}/note.md`, [page]],
  ])('asks with %s', async (_name, entry, extra, removed) => {
    const added = [extra, page, layout, ...solo].map((file) => [file, 'x']);
    inBase({ ...Object.fromEntries(added), [CONFIG]: nextConfig(entry) });
    remove(...removed);
    await expectAsked();
  });
});

describe('a file that cannot be checked is not a missing file', () => {
  it('asks when the folder of a remaining catch-all cannot be read', async () => {
    inBase({ [`${APP}/[...slug]/page.tsx`]: 'x' });
    remove(DEMO);
    denied = [`${APP}/[...slug]`];
    await expectAsked();
  });

  it('asks when the child pages under a removed layout cannot be read', async () => {
    const parent = [`${APP}/demo/page.tsx`, `${APP}/demo/layout.tsx`];
    inBase(Object.fromEntries(parent.map((file) => [file, 'x'])));
    remove(...parent);
    denied = [`${APP}/demo/today-progress`];
    await expectAsked();
  });

  it('asks when next.config cannot be checked', async () => {
    const harmless = "redirects: async () => [{ source: '/a', destination: '/b' }]";
    inBase({ [CONFIG]: nextConfig(harmless) });
    remove(DEMO);
    failure = 'EPERM';
    denied = [CONFIG];
    await expectAsked();
  });

  it.each([
    ['a remaining page', `${APP}/tasks`],
    ['the deleted file', DEMO],
  ])('asks on an I/O error while checking %s', async (_name, path) => {
    remove(DEMO);
    failure = 'EIO';
    denied = [path];
    await expectAsked();
  });

  it('asks when git could not open a folder while listing', async () => {
    remove(DEMO);
    gitWarning = "warning: could not open directory 'rapitas-frontend/x/': Permission denied";
    await expectAsked();
  });
});

describe('a warning from git in any language means the list may be incomplete', () => {
  it.each([
    [
      'Japanese',
      "warning: ディレクトリ 'rapitas-frontend/x/' を開けませんでした: Permission denied",
    ],
    [
      'German',
      "Warnung: Konnte Verzeichnis 'rapitas-frontend/x/' nicht öffnen: Keine Berechtigung",
    ],
    ['French', "attention : impossible d'ouvrir le répertoire 'rapitas-frontend/x/'"],
  ])('asks on a %s warning from the file list', async (_language, warning) => {
    remove(DEMO);
    gitWarning = warning;
    await expectAsked();
  });

  it('lists the files with the C locale', async () => {
    remove(DEMO);
    await expectPass(['/demo/today-progress']);
    const print = 'node -p "process.env.LC_ALL + process.env.LANG"';
    const result = await runner.runCmd(print, dir, listingOptions);
    expect(result.stdout.trim()).toBe('CC');
  });

  it('passes when only the diff warns about line endings', async () => {
    remove(DEMO);
    warnedCommand = '--name-status';
    gitWarning = "warning: in the working copy of 'a.ts', LF will be replaced by CRLF";
    await expectPass(['/demo/today-progress']);
  });
});

describe('a folder spelled %5F serves a URL that starts with an underscore', () => {
  const encoded = `${APP}/%5Fdemo/page.tsx`;

  it('records the URL the folder served', async () => {
    inBase({ [encoded]: 'x' });
    remove(encoded);
    await expectPass(['/_demo']);
  });
});
