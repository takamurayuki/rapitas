/**
 * screen-deletion-check
 *
 * Tells whether a task's screen changes only remove pages of rapitas's frontend, so there is no
 * finished screen for a person to check (#2299). Decides from the diff, the files of the branch
 * and next.config alone; no server is started. Anything it cannot read is "not only a removal".
 * Not responsible for asking or recording (screen-mock-result-question.ts).
 */
import { lstatSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { createLogger } from '../../../config/logger';
import { spawnQuiet } from '../../agents/verification/quiet-verification';
import { runCmd, type RunCmdOptions } from '../../agents/verification/verify-command-runner';
import { isRapitasRepository } from './screen-mock-design-rules';
import { mayServeRoute, readRoutingSources } from './screen-next-config-rules';
import { appRouteOf, patternsOverlap, urlSegmentOf, type RoutePattern } from './screen-route-rules';

const log = createLogger('screen-deletion-check');

const FRONTEND = 'rapitas-frontend';
const APP = `${FRONTEND}/src/app`;
const ROUTE_FILE = /^(page\.(tsx|ts|jsx|js|mdx)|route\.(ts|js))$/;
/** Places that serve or reroute URLs in ways this check does not read. */
const UNREAD_ROUTING =
  /^rapitas-frontend\/((src\/)?pages\/|app\/|(src\/)?(middleware|proxy)\.[cm]?[jt]sx?$)/;
const NEXT_CONFIG = /^rapitas-frontend\/next\.config\.[cm]?[jt]s$/;

// So that git words its warnings and errors the same way on every machine.
const C_LOCALE: RunCmdOptions = {
  spawn: (command, options) =>
    spawnQuiet(command, { ...options, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } }),
};

/**
 * Output of one git command. `wholeList` refuses any warning: git exits 0 after skipping a folder
 * it cannot open, and no text of that warning is relied on.
 */
async function git(dir: string, args: string, wholeList = false): Promise<string> {
  const result = await runCmd(`git -c core.quotepath=off ${args}`, dir, C_LOCALE);
  if (result.code !== 0 || (wholeList && result.stderr.trim() !== ''))
    throw new Error(`git ${args} failed: ${result.stderr.slice(0, 300)}`);
  return result.stdout;
}

/**
 * Whether the path is on disk. Only "no such entry" means it is not: `existsSync` also answers
 * false for a path it may not look at, which would hide a page or config that is still there.
 */
function isOnDisk(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

/** Folders between `src/app` and the file. */
const foldersOf = (file: string) =>
  posix.dirname(file).slice(APP.length).split('/').filter(Boolean);

const urlOf = (folders: string[]) =>
  `/${folders
    .filter((f) => !/^\([^().]+\)$/.test(f))
    .map(urlSegmentOf)
    .join('/')}`;

/** Paths that are gone from the disk and recorded as deleted since the base. */
async function deletedPaths(dir: string, base: string): Promise<Set<string>> {
  const out = (await git(dir, `diff ${base} --name-status --no-renames -z`)).split('\0');
  const deleted = new Set<string>();
  for (let i = 0; i + 1 < out.length; i += 2)
    if (out[i] === 'D' && !isOnDisk(join(dir, out[i + 1]!))) deleted.add(out[i + 1]!);
  return deleted;
}

/** Whether next.config may send a URL from or to one of the routes; unreadable counts as yes. */
async function configMayServe(dir: string, configs: string[], routes: string[]) {
  for (const config of configs) {
    const values = readRoutingSources(config, await readFile(join(dir, config), 'utf8'));
    if (!values || values.some((value) => mayServeRoute(value, routes))) return true;
  }
  return false;
}

async function removedRoutes(dir: string, base: string, files: string[]): Promise<string[] | null> {
  // git reports paths from the top of the repository, so `dir` must be that top.
  if ((await git(dir, 'rev-parse --show-prefix')).trim() !== '') return null;
  if (!(await isRapitasRepository(dir))) return null;
  const deleted = await deletedPaths(dir, base);
  if (!files.every((f) => deleted.has(f))) return null;
  const pages = files.filter((f) => f.startsWith(`${APP}/`) && posix.basename(f) === 'page.tsx');
  if (pages.length === 0) return null;
  const pageDirs = pages.map((p) => posix.dirname(p));
  if (!files.every((f) => pageDirs.some((d) => f.startsWith(`${d}/`)))) return null;

  const listing = `ls-files -z --cached --others --exclude-standard -- ${FRONTEND}`;
  const listed = await git(dir, listing, true);
  const remaining = listed.split('\0').filter((f) => f && isOnDisk(join(dir, f)));
  if (remaining.some((f) => UNREAD_ROUTING.test(f))) return null;

  // A removed layout or component above a page that stays changes what that page shows.
  const childPages = remaining.filter((f) => /^page\.(tsx|ts|jsx|js|mdx)$/.test(posix.basename(f)));
  const changesChild = files
    .filter((f) => posix.basename(f) !== 'page.tsx')
    .some((f) =>
      pageDirs.some((d) => f.startsWith(`${d}/`) && childPages.some((p) => p.startsWith(`${d}/`))),
    );
  if (changesChild) return null;

  const routes: RoutePattern[] = [];
  for (const page of pages) {
    const route = appRouteOf(foldersOf(page), 'deleted');
    if (!route || route === 'private') return null;
    routes.push(route);
  }
  for (const file of remaining) {
    if (!file.startsWith(`${APP}/`) || !ROUTE_FILE.test(posix.basename(file))) continue;
    const other = appRouteOf(foldersOf(file), 'remaining');
    if (other === 'private') continue;
    if (!other || routes.some((route) => patternsOverlap(route, other))) return null;
  }
  const urls = [...new Set(pages.map((p) => urlOf(foldersOf(p))))].sort();
  // The top page is always shown to a person: too much can lead to it to tell from the files.
  if (urls.includes('/')) return null;
  const configs = remaining.filter((f) => NEXT_CONFIG.test(f));
  return (await configMayServe(dir, configs, urls)) ? null : urls;
}

/**
 * The routes a removal-only task takes away.
 *
 * @param input - The directory and base the diff was read with, and its screen files /
 *   差分を読んだ作業場所と基点、画面ファイル
 * @returns The removed routes, or null when a person still has to check; never throws /
 *   消した道筋。確認が要るか読めなければ null。例外は投げない
 */
export async function checkScreenDeletion(input: {
  dir: string;
  base: string;
  files: string[];
}): Promise<string[] | null> {
  try {
    return await removedRoutes(input.dir, input.base, input.files);
  } catch (err) {
    log.warn({ err, dir: input.dir }, '[screen-deletion] could not decide, so the person is asked');
    return null;
  }
}
