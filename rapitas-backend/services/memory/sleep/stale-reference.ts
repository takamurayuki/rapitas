/**
 * stale-reference
 *
 * Nightly check of knowledge that points at files or functions: each is looked
 * up on the theme's default branch (git, no checkout), and an entry whose
 * references are gone is marked `stale` with the missing names as its reason
 * and held at or below dormant. A mark is lifted once every reference exists
 * again. Entries without a theme or repository are not judged.
 */
import { execFile } from 'child_process';
import { createLogger } from '../../../config/logger';
import { DORMANT_DECAY_CAP, SLEEP_SOURCE_TYPES, yieldToLoop } from './sleep-config';
import { extractReferences } from './stale-reference-extract';
import type { SleepDb } from './sleep-db';

const log = createLogger('memory:sleep:stale');

/** `validationMethod` prefix of a stale mark. */
export const STALE_METHOD_PREFIX = 'stale_ref: ';

const MAX_REASON_NAMES = 5;

/** Runs git with an argument list (never through a shell). */
export type GitRunner = (args: string[], cwd: string) => Promise<{ code: number; stdout: string }>;

/** Default runner: execFile, 10 s timeout, large buffer for `ls-tree -r`. */
export const execGit: GitRunner = (args, cwd) =>
  new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, timeout: 10_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        const code =
          err == null
            ? 0
            : typeof (err as { code?: unknown }).code === 'number'
              ? (err as { code: number }).code
              : -1;
        resolve({ code, stdout: String(stdout ?? '') });
      },
    );
  });

/** Result of one stage run. */
export interface StaleReferenceResult {
  checked: number;
  marked: number;
  cleared: number;
  skippedTheme: number;
  nextCursor: number;
  timedOut: boolean;
}

interface RepoView {
  ref: string;
  cwd: string;
  files: Set<string>;
  functions: Map<string, boolean | null>;
}

async function openRepo(
  git: GitRunner,
  theme: { workingDirectory: string | null; defaultBranch: string | null } | undefined,
): Promise<RepoView | null> {
  if (!theme?.workingDirectory) return null;
  const ref = theme.defaultBranch || 'develop';
  const cwd = theme.workingDirectory;
  const ok = await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd);
  if (ok.code !== 0) return null;
  const tree = await git(['ls-tree', '-r', '--name-only', ref], cwd);
  if (tree.code !== 0) return null;
  const files = new Set(tree.stdout.split(/\r?\n/).filter(Boolean));
  return { ref, cwd, files, functions: new Map() };
}

function hasPath(repo: RepoView, p: string): boolean {
  if (repo.files.has(p)) return true;
  // A path written relative to a package dir (services/x.ts for rapitas-backend/services/x.ts).
  const suffix = `/${p}`;
  for (const f of repo.files) if (f.endsWith(suffix)) return true;
  return false;
}

/** true = found, false = absent, null = git could not tell. */
async function hasFunction(git: GitRunner, repo: RepoView, name: string): Promise<boolean | null> {
  const cached = repo.functions.get(name);
  if (cached !== undefined) return cached;
  const r = await git(['grep', '-q', '-F', '-e', name, repo.ref], repo.cwd);
  const found = r.code === 0 ? true : r.code === 1 ? false : null;
  repo.functions.set(name, found);
  return found;
}

/**
 * Mark or clear stale references for the next batch of entries after `cursor`.
 *
 * @param p.db - DB. / DB
 * @param p.now - Reference time. / 基準時刻
 * @param p.deadline - Epoch ms to stop at. / 締め切り
 * @param p.cursor - Last entry id handled the previous night (0 = start). / 前回の位置
 * @param p.maxEntries - Entries per night. / 1晩の上限
 * @param p.git - git runner (tests use a real temporary repository). / git の実行
 * @returns Counts and the cursor for the next night. / 件数と次の位置
 */
export async function runStaleReferenceCheck(p: {
  db: SleepDb;
  now: Date;
  deadline: number;
  cursor: number;
  maxEntries: number;
  git?: GitRunner;
}): Promise<StaleReferenceResult> {
  const git = p.git ?? execGit;
  const res: StaleReferenceResult = {
    checked: 0,
    marked: 0,
    cleared: 0,
    skippedTheme: 0,
    nextCursor: p.cursor,
    timedOut: false,
  };
  const entries = await p.db.knowledgeEntry.findMany({
    where: {
      id: { gt: p.cursor },
      forgettingStage: { in: ['active', 'dormant'] },
      sourceType: { in: [...SLEEP_SOURCE_TYPES] },
      validationStatus: { not: 'rejected' },
      themeId: { not: null },
    },
    select: {
      id: true,
      themeId: true,
      title: true,
      content: true,
      contentHash: true,
      forgettingStage: true,
      decayScore: true,
      validationStatus: true,
    },
    orderBy: { id: 'asc' },
    take: p.maxEntries,
  });
  const themeIds = [
    ...new Set(entries.map((e) => e.themeId).filter((t): t is number => t != null)),
  ];
  const themes = new Map(
    (
      await p.db.theme.findMany({
        where: { id: { in: themeIds } },
        select: { id: true, workingDirectory: true, defaultBranch: true },
      })
    ).map((t) => [t.id, t]),
  );
  const repos = new Map<number, RepoView | null>();

  let last = p.cursor;
  for (let i = 0; i < entries.length; i++) {
    if (Date.now() >= p.deadline) {
      res.timedOut = true;
      break;
    }
    if (i > 0 && i % 20 === 0) await yieldToLoop();
    const e = entries[i];
    last = e.id;
    const themeId = e.themeId as number;
    if (!repos.has(themeId)) repos.set(themeId, await openRepo(git, themes.get(themeId)));
    const repo = repos.get(themeId);
    if (!repo) {
      res.skippedTheme++;
      continue;
    }
    const refs = extractReferences(`${e.title}\n${e.content}`);
    if (refs.paths.length === 0 && refs.functions.length === 0) continue;
    res.checked++;
    const missing = refs.paths.filter((path) => !hasPath(repo, path));
    let unknown = false;
    for (const f of refs.functions) {
      const found = await hasFunction(git, repo, f);
      if (found === null) unknown = true;
      else if (!found) missing.push(`${f}()`);
    }
    if (missing.length > 0 && e.validationStatus !== 'stale') {
      // NOTE: contentHash in the where clause — an entry edited since it was
      // read is left for the next pass instead of marked on stale text.
      const r = await p.db.knowledgeEntry.updateMany({
        // NOTE: stage and status as read are part of the condition too — git can
        // take seconds, and an entry merged away meanwhile (archived + rejected,
        // merged_into:<id>) must keep its pointer and stay out of recall (F3).
        where: {
          id: e.id,
          contentHash: e.contentHash,
          forgettingStage: e.forgettingStage,
          validationStatus: e.validationStatus,
        },
        data: {
          validationStatus: 'stale',
          validationMethod: `${STALE_METHOD_PREFIX}${missing.slice(0, MAX_REASON_NAMES).join(', ')}`,
          validatedAt: p.now,
          ...(e.forgettingStage === 'active'
            ? { forgettingStage: 'dormant', decayScore: Math.min(e.decayScore, DORMANT_DECAY_CAP) }
            : {}),
        },
      });
      res.marked += r.count;
    } else if (missing.length === 0 && !unknown && e.validationStatus === 'stale') {
      const r = await p.db.knowledgeEntry.updateMany({
        where: {
          id: e.id,
          contentHash: e.contentHash,
          forgettingStage: e.forgettingStage,
          validationStatus: 'stale',
        },
        data: { validationStatus: 'pending', validationMethod: null, validatedAt: null },
      });
      res.cleared += r.count;
    }
  }
  // A short page means the end of the table: start over next night.
  res.nextCursor = res.timedOut || entries.length >= p.maxEntries ? last : 0;
  log.info(res, 'Stale-reference check finished');
  return res;
}
