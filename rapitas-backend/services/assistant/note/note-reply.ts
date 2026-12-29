/**
 * NoteReply
 *
 * Reads the model's note reply: a META line, then ordered parts, each opened by
 * a marker line of its own.
 * Not responsible for what a markdown part says: its text is never read or edited.
 */
import { NoteDraftUnavailableError } from '../../notes/note-draft';
import type { NoteBlock, OfferedSource } from './note-sources';

/** The reply's fields. */
export interface DraftReply {
  diagramRequested: boolean;
  title: string;
  sources: OfferedSource[];
  blocks: NoteBlock[];
}

const PART_MARKERS = new Map<string, NoteBlock['type']>([
  ['@@MARKDOWN', 'markdown'],
  ['@@MERMAID', 'mermaid'],
]);
const END_MARKER = '@@END';

/** One part, or null when it holds nothing usable. */
function toBlock(type: NoteBlock['type'], text: string): NoteBlock | null {
  if (type === 'markdown') return text.trim() ? { type, text } : null;
  const code = text.trim();
  // A part carrying its own fence would break out of the one the code adds.
  return code && !code.includes('```') ? { type, code } : null;
}

/**
 * The parts between the marker lines. A marker is a whole line, so parts are
 * taken as written without escaping; whatever follows the last end marker (a
 * fence around the whole reply) is left out.
 */
function readBlocks(lines: readonly string[]): NoteBlock[] {
  const marks = lines.map((line) => line.trimEnd());
  const lastEnd = marks.lastIndexOf(END_MARKER);
  const stop = lastEnd < 0 ? lines.length : lastEnd;
  const starts = marks.flatMap((mark, i) => (i < stop && PART_MARKERS.has(mark) ? [i] : []));
  return starts.flatMap((start, n) => {
    const next = starts[n + 1] ?? stop;
    let text = lines.slice(start + 1, next).join('\n');
    // Before a marker line, a trailing '\r' belongs to the line break, not the text.
    if (next < lines.length && text.endsWith('\r')) text = text.slice(0, -1);
    const block = toBlock(PART_MARKERS.get(marks[start]) as NoteBlock['type'], text);
    return block ? [block] : [];
  });
}

/**
 * Read the reply's fixed fields: a JSON header, then the ordered parts.
 *
 * @param reply - The model's whole answer / モデルの返事全体
 * @returns The header fields and the parts in order / 見出し欄と順に並んだ部品
 * @throws {NoteDraftUnavailableError} when the fields or the body are missing / 欄や本文が無いとき
 */
export function parseReply(reply: string): DraftReply {
  const lines = reply.split('\n');
  const first = lines.findIndex((line) => PART_MARKERS.has(line.trimEnd()));
  const head = lines.slice(0, first < 0 ? lines.length : first).join('\n');
  let meta: { diagramRequested?: unknown; title?: unknown; sources?: unknown };
  try {
    meta = JSON.parse(head.slice(head.indexOf('{'), head.lastIndexOf('}') + 1));
  } catch {
    throw new NoteDraftUnavailableError('model answered without the reply fields');
  }
  if (typeof meta?.diagramRequested !== 'boolean') {
    throw new NoteDraftUnavailableError('model answered without diagramRequested');
  }
  // The whole reply: an end marker before the first part ends the reply too.
  const blocks = readBlocks(lines);
  if (!blocks.some((block) => block.type === 'markdown')) {
    throw new NoteDraftUnavailableError('model answered without a note body');
  }
  const offered: unknown[] = Array.isArray(meta.sources) ? meta.sources : [];
  return {
    diagramRequested: meta.diagramRequested,
    title: typeof meta.title === 'string' ? meta.title : '',
    sources: offered.flatMap((entry) => {
      const { url, title } = (entry ?? {}) as { url?: unknown; title?: unknown };
      if (typeof url !== 'string') return [];
      return [{ url, title: typeof title === 'string' ? title : undefined }];
    }),
    blocks,
  };
}
