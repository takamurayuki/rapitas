/**
 * finding-references
 *
 * Extracts file paths, line numbers and identifiers from a reviewer finding's
 * evidence / repro / summary fields by fixed shape rules, maps the cited paths
 * onto a given file list, and shares excerpts between the findings. Pure;
 * listing and reading the worktree is collect-verifier-material.ts's job.
 */
import { isAbsolute, relative, sep } from 'node:path';
import type { ReviewFinding } from '../review-findings';
import type { ExcerptRange } from './excerpt';

/** An inclusive, 1-based line range cited by a finding. */
export interface LineRange {
  start: number;
  end: number;
}

/** One cited path. */
export interface PathReference {
  /** Cited path with `/` separators. */
  path: string;
  /** Shorter readings when Japanese prose is glued to the front of the path. */
  alternatives: string[];
  lines: LineRange[];
}

/** Everything one finding points at. */
export interface FindingReferences {
  paths: PathReference[];
  identifiers: string[];
  /** Identifiers beyond the per-finding limit. */
  droppedIdentifiers: number;
}

/** Most identifiers searched per finding, so long prose cannot widen the search. */
export const MAX_IDENTIFIERS_PER_FINDING = 8;
/** Most same-named files or definitions shown when the choice stays open. */
const MAX_CANDIDATES = 3;
/** Most excerpts shown, so each one keeps a usable share of the budget. */
export const MAX_EXCERPTS = 24;

/** Lines of one file a finding asks to see. */
export interface Wanted {
  path: string;
  range: ExcerptRange;
}

/** A merged excerpt and the numbers of the findings that asked for it. */
export interface Excerpt extends Wanted {
  findings: Set<number>;
}

/** Merge overlapping ranges per file and point each finding at the merged excerpts. */
export function mergeExcerpts(perFinding: Wanted[][]): Excerpt[][] {
  const all = perFinding.flatMap((list, i) => list.map((wanted) => ({ wanted, finding: i + 1 })));
  all.sort(
    (a, b) =>
      a.wanted.path.localeCompare(b.wanted.path) || a.wanted.range.start - b.wanted.range.start,
  );
  const merged = new Map<Wanted, Excerpt>();
  let current: Excerpt | undefined;
  for (const { wanted, finding } of all) {
    const { path, range } = wanted;
    if (current?.path === path && range.start <= current.range.end) {
      current.range = {
        start: current.range.start,
        end: Math.max(current.range.end, range.end),
        focus: [...new Set([...current.range.focus, ...range.focus])],
      };
    } else current = { path, range, findings: new Set() };
    current.findings.add(finding);
    merged.set(wanted, current);
  }
  return perFinding.map((list) => [...new Set(list.map((wanted) => merged.get(wanted)!))]);
}

/** Take each finding's first excerpt, then each second one, up to the limit. */
export function selectRoundRobin(perFinding: Excerpt[][]): Set<Excerpt> {
  const chosen = new Set<Excerpt>();
  const rounds = Math.max(0, ...perFinding.map((list) => list.length));
  for (let r = 0; r < rounds; r++) {
    for (const list of perFinding) {
      const item = list[r];
      if (item && chosen.size < MAX_EXCERPTS) chosen.add(item);
    }
  }
  return chosen;
}

const EXTENSIONS =
  'tsx|ts|jsx|json|js|mjs|cjs|md|yml|yaml|toml|rs|dart|py|go|java|kt|swift|sql|prisma|css|scss|html|sh|ps1|bat|cfg|conf|ini|txt|lock|xml|pem|key|p12|pfx|jks|keystore';
// Japanese letters are path characters (Japanese file names); punctuation is not.
const PATH_CHARS = String.raw`[\p{L}\p{N}_.@$+\-/\\\[\]()]`;
const DOTENV = String.raw`(?:(?:[\w.\-]+[/\\])+|(?<![\w$.]))\.env(?:\.[A-Za-z0-9_\-]+)*`;
const FILE = String.raw`(?:[A-Za-z]:(?=[/\\]))?${PATH_CHARS}+?\.(?:${EXTENSIONS})(?![A-Za-z0-9_]|\.[A-Za-z0-9])`;
const LINE = String.raw`(?:[:：](\d+)(?:\s*[-–〜~]\s*(\d+))?|#L(\d+)(?:-L?(\d+))?)?`;
const PATH_RE = new RegExp(String.raw`(${DOTENV}|${FILE})${LINE}`, 'gu');
const CHAIN_RE = /[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g;
const STOP_WORDS = new Set(
  'null undefined true false if for while switch return const await async string number boolean'.split(
    ' ',
  ),
);

/** Cut a leading bracket that belongs to the prose, keeping balanced `[id]` / `(group)`. */
function trimUnbalanced(path: string): string {
  const open: number[] = [];
  let cut = 0;
  for (let i = 0; i < path.length; i++) {
    const c = path[i]!;
    if (c === '(' || c === '[') open.push(i);
    else if (c === ')' || c === ']') {
      if (open.pop() === undefined) cut = i + 1;
    }
  }
  if (open.length > 0) cut = Math.max(cut, open[open.length - 1]! + 1);
  return path.slice(cut);
}

/** Readings of the path that start right after a run of non-ASCII characters. */
function alternativesOf(path: string): string[] {
  const out: string[] = [];
  for (let i = 1; i < path.length; i++) {
    if (path.charCodeAt(i - 1) > 127 && path.charCodeAt(i) <= 127 && path[i] !== '.') {
      out.push(path.slice(i));
    }
  }
  return out;
}

function isIdentifierShape(name: string): boolean {
  return /^[a-z_$][a-z0-9_$]*[A-Z]/.test(name) || /^(?:[A-Z][a-z0-9]+){2,}/.test(name)
    ? true
    : name.includes('_');
}

/**
 * Extract the paths, lines and identifiers one finding cites.
 *
 * @param finding - Only evidence / repro / summary are read / 指摘
 * @returns References in order of appearance / 出現順の参照
 */
export function extractFindingReferences(
  finding: Pick<ReviewFinding, 'summary' | 'evidence' | 'repro'>,
): FindingReferences {
  const paths = new Map<string, PathReference>();
  const identifiers = new Set<string>();
  for (const text of [finding.evidence, finding.repro, finding.summary]) {
    if (!text) continue;
    const rest = text.replace(PATH_RE, (...m: unknown[]) => {
      const [, raw, a, b, c, d] = m as Array<string | undefined>;
      const path = trimUnbalanced(raw!.replace(/\\/g, '/')).replace(/^(?:\.\/)+/, '');
      const ref = paths.get(path) ?? { path, alternatives: alternativesOf(path), lines: [] };
      paths.set(path, ref);
      const from = Number(a ?? c);
      if (from > 0) {
        const to = Number(b ?? d ?? from);
        ref.lines.push({ start: Math.min(from, to), end: Math.max(from, to) });
      }
      // A space keeps the path's own words out of the identifier pass.
      return ' ';
    });
    // Odd segments of a backtick split are the quoted ones.
    rest.split('`').forEach((segment, index) => {
      const quoted = index % 2 === 1;
      for (const match of segment.matchAll(CHAIN_RE)) {
        const name = match[0].split('.').pop()!;
        const called = segment[match.index + match[0].length] === '(';
        if (name.length < 2 || STOP_WORDS.has(name)) continue;
        if (quoted || called || isIdentifierShape(name)) identifiers.add(name);
      }
    });
  }
  const all = [...identifiers];
  return {
    paths: [...paths.values()],
    identifiers: all.slice(0, MAX_IDENTIFIERS_PER_FINDING),
    droppedIdentifiers: Math.max(0, all.length - MAX_IDENTIFIERS_PER_FINDING),
  };
}

/** Whether the target stays under the root. */
export const isInside = (root: string, target: string) => {
  const rel = relative(root, target);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/** Exact then suffix match; a diff's `a/` `b/` prefix is dropped only if needed. */
function matchListed(files: string[], cited: string): string[] {
  for (const name of [cited, cited.replace(/^[ab]\//, '')]) {
    if (files.includes(name)) return [name];
    const hits = files.filter((f) => f.endsWith(`/${name}`));
    if (hits.length > 0) return hits;
  }
  return [];
}

/** Prefer the changed files, then cap, saying so when the choice stays open. */
export function narrow<T>(
  all: T[],
  preferred: (item: T) => boolean,
  say: (count: number) => void,
): T[] {
  const first = all.filter(preferred);
  const pool = first.length > 0 ? first : all;
  if (pool.length > 1) say(pool.length);
  return pool.slice(0, MAX_CANDIDATES);
}

/** Map cited paths onto listed files, noting every one that cannot be shown. */
export function resolvePaths(
  root: string,
  files: string[],
  paths: PathReference[],
  changed: string[],
  note: (text: string) => void,
): Array<{ path: string; lines: PathReference['lines'] }> {
  const out: Array<{ path: string; lines: PathReference['lines'] }> = [];
  for (const ref of paths) {
    let cited = ref.path;
    const absolute = isAbsolute(cited) || /^[A-Za-z]:/.test(cited);
    if (cited.split('/').includes('..') || (absolute && !isInside(root, cited))) {
      note(`${cited} は作業ツリーの外を指しうるため読みません`);
      continue;
    }
    if (absolute) cited = relative(root, cited).replace(/\\/g, '/');
    const names = [cited, ...ref.alternatives];
    const hits = names.map((n) => matchListed(files, n)).find((h) => h.length > 0);
    if (!hits) {
      const name = ref.alternatives[0] ?? cited;
      const removed = changed.some((f) => f === name || f.endsWith(`/${name}`));
      note(
        `${name} は存在しないか git の対象外です${removed ? '（この差分で削除または移動）' : ''}`,
      );
      continue;
    }
    const picked = narrow(
      hits,
      (f) => changed.includes(f),
      (count) => note(`${cited} は候補が${count}件あります（最大3件を表示）`),
    );
    out.push(...picked.map((path) => ({ path, lines: ref.lines })));
  }
  return out;
}
