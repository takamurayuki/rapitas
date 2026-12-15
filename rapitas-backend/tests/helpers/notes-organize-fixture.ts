/**
 * notes-organize-fixture
 *
 * The fixed data of nav78 §4.2「固定データの作り方」 for the folder organizer
 * tests. Notes come in "lines" whose shared part — the title and the first
 * 600 characters of the body — is drawn from one script only, disjoint
 * between lines:
 *
 *   A = katakana, B = hiragana, G = kanji, X = full-width capitals.
 *
 * So two notes of one line have sim = 1.0 (each one's query — title + first
 * 600 body characters — is wholly inside the other's document), and notes of
 * different lines share no bigram (sim = 0). Past the 600th character each
 * note carries its own number (`#0001`), outside the query. Every note is
 * `source = manual`, unlinked, untagged, with no docType. Ids sort in the
 * same order as createdAt (A001 is the oldest A).
 *
 * The tests compute sim / fit from these rows before relying on them.
 */
import { createStage1Db, type Stage1Db } from './notes-stage1-db';

type Row = Record<string, unknown>;

/** The scripts the lines are drawn from. */
const SCRIPTS = {
  A: [0x30a1, 0x30f6],
  B: [0x3041, 0x3093],
  G: [0x4e00, 0x4fff],
  X: [0xff21, 0xff3a],
} as const;

/** A line name. */
export type Line = keyof typeof SCRIPTS;

/** Characters of the shared body part; the query reads exactly this many. */
export const SHARED_BODY_CHARS = 600;

function draw(line: Line, length: number, salt: number): string {
  const [lo, hi] = SCRIPTS[line];
  let state = (salt * 2654435761) >>> 0 || 1;
  let out = '';
  for (let i = 0; i < length; i += 1) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    out += String.fromCharCode(lo + (state % (hi - lo + 1)));
  }
  return out;
}

/** A line's shared title (t_L). */
export const lineTitle = (line: Line): string => draw(line, 12, 7);

/** A line's shared 600-character body head (B_L). */
export const lineBody = (line: Line): string => draw(line, SHARED_BODY_CHARS, 11);

/** The 601st-character-onward tag of one note. */
export const noteNumber = (n: number): string => `#${String(n).padStart(4, '0')}`;

/** Base createdAt; note k of a fixture is k minutes after it. */
const BASE = Date.parse('2026-10-01T00:00:00Z');

/** One note of a line, unclassified unless `extra` says otherwise. */
export function lineNote(id: string, line: Line, order: number, extra: Row = {}, tail = ''): Row {
  const created = new Date(BASE + order * 60_000);
  return {
    id,
    title: lineTitle(line),
    content: `${lineBody(line)}${noteNumber(order)}${tail}`,
    createdAt: created,
    updatedAt: created,
    version: `v-${id}`,
    source: 'manual',
    ...extra,
  };
}

/**
 * `count` notes of one line, ids `<prefix><NNN>` from `from`, created in id
 * order after `offset` earlier notes.
 */
export function lineNotes(
  line: Line,
  count: number,
  opts: { prefix?: string; from?: number; offset?: number; extra?: Row } = {},
): Row[] {
  const prefix = opts.prefix ?? line;
  const from = opts.from ?? 1;
  return Array.from({ length: count }, (_, i) => {
    const n = from + i;
    return lineNote(
      `${prefix}${String(n).padStart(3, '0')}`,
      line,
      (opts.offset ?? 0) + i,
      opts.extra,
    );
  });
}

/** A database with the given folders and notes (NULL partition unless set). */
export function organizeDb(seed: {
  folders?: Row[];
  notes?: Row[];
  extra?: Partial<Record<string, Row[]>>;
}): Stage1Db {
  return createStage1Db({
    noteFolder: seed.folders ?? [],
    note: seed.notes ?? [],
    ...(seed.extra ?? {}),
  });
}

/** A namer that answers `<line>系統` from the first note's title script, as §4.2 asks. */
export function fixedNamer(names: Partial<Record<Line, string>> = {}) {
  return async (input: { notes: { title: string }[] }): Promise<string> => {
    const title = input.notes[0]?.title ?? '';
    for (const line of Object.keys(SCRIPTS) as Line[]) {
      if (title === lineTitle(line)) return names[line] ?? `${line}系統`;
    }
    return '系統';
  };
}
