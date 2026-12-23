/**
 * NoteProposal
 *
 * Writes an explanation up as a note draft (diagram check, verified citations)
 * and decides which theme it would be saved in.
 * Not responsible for saving: nothing here writes.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { sendAIMessage } from '../../../utils/ai-client';
import { getAuxAiMode } from '../../../utils/ai-client/aux-ai-mode';
import { isLocalLLMEnabled } from '../../local-llm/local-llm-manager';
import { NoteDraftUnavailableError, resolveNoteDraftTitle } from '../../notes/note-draft';
import { NOTE_MARKDOWN_FORMAT_RULES } from '../../notes/note-format-rules';
import { prepareNewMarkdownContent } from '../../notes/inline-html';
import { scopeWhere } from '../../notes/note-scope';
import {
  assembleNoteContent,
  verifySources,
  type NoteSourceLink,
  type OfferedSource,
} from './note-sources';

const logger = createLogger('note-proposal');

/** Most recent conversation turns handed to the model. */
export const MAX_CONVERSATION_TURNS = 12;
/** Characters of conversation handed to the model; the oldest turns go first. */
export const MAX_CONVERSATION_CHARS = 16_000;
/** A web search plus a long note does not fit the default two minutes. */
const DRAFT_TIMEOUT_MS = 300_000;
const DRAFT_MAX_TOKENS = 4096;

/** One earlier turn of the conversation. */
export interface ConversationTurn {
  role: 'user' | 'assistant';
  content: string;
}

/** A note ready to be shown for confirmation. */
export interface NoteProposal {
  title: string;
  content: string;
  sources: NoteSourceLink[];
}

/** A diagram was asked for and two attempts produced none. */
export class NoteDiagramMissingError extends Error {
  constructor() {
    super('the draft has no mermaid diagram');
    this.name = 'NoteDiagramMissingError';
  }
}

const SYSTEM_PROMPT = `あなたは rapitas のアシスタント「ラピ」です。
依頼と直前の会話をもとに、後から読み返して学べるノート（教材）を書きます。

守ること:
1. 内容に合わせて、見出し・箇条書き・表・コードを使う。
2. 図は本文に書かず、diagrams に mermaid のコードだけを1図1要素で入れる（\`\`\` は付けない）。依頼が図を求めていれば diagramRequested を true にして必ず1つ以上入れる。図を断っているか、求めていなければ false。
3. ウェブを検索できる場合は内容を確かめ、実際に参照したページだけを sources に書く。確かめられないときは空の配列にする。記憶から URL を作らない。
4. 本文に URL や、このノートの出典一覧は書かない。出典はシステムが sources から付ける。
5. 全体をコードブロックで囲まず、次の形だけで答える。META は1行の JSON、本文は BODY: の次の行から Markdown のまま書き、最後の行に END_BODY を置く:

META: {"diagramRequested": true, "title": "30字以内の日本語", "diagrams": ["flowchart LR\\n  A --> B"], "sources": [{"url": "https://...", "title": "ページの題名"}]}
BODY:
<本文>
END_BODY

${NOTE_MARKDOWN_FORMAT_RULES}

このノートでは、上の書式のうち図の書き方は本文ではなく diagrams に適用する。`;

/** The newest turns that fit both limits, oldest first. */
function recentTurns(conversation: readonly ConversationTurn[]): ConversationTurn[] {
  const kept: ConversationTurn[] = [];
  let total = 0;
  for (const turn of conversation.slice(-MAX_CONVERSATION_TURNS).reverse()) {
    total += turn.content.length;
    if (total > MAX_CONVERSATION_CHARS) break;
    kept.unshift(turn);
  }
  return kept;
}

function userMessage(text: string, conversation: readonly ConversationTurn[]): string {
  const turns = recentTurns(conversation)
    .map((t) => `${t.role === 'user' ? '利用者' : 'ラピ'}: ${t.content}`)
    .join('\n\n');
  return [turns ? `直前の会話:\n${turns}` : '', `依頼:\n${text}`].filter(Boolean).join('\n\n');
}

/** The reply's fields. */
interface DraftReply {
  diagramRequested: boolean;
  title: string;
  sources: OfferedSource[];
  diagrams: string[];
  body: string;
}

const BODY_START = '\nBODY:';
const BODY_END = '\nEND_BODY';

/**
 * The text between the two marker lines, exactly as written. A multi-line body
 * full of quotes is escaped unreliably inside JSON, so it is delimited instead;
 * anything after the end marker (a fence around the whole reply) is left out.
 */
function bodyBetween(reply: string, start: number): string {
  const lineEnd = reply.indexOf('\n', start + 1);
  if (lineEnd < 0 || reply.slice(start + BODY_START.length, lineEnd).trim()) return '';
  // Kept with its leading '\n', so an end marker right after BODY: is still found.
  const rest = reply.slice(lineEnd);
  let end = rest.lastIndexOf(BODY_END);
  if (end < 0) return rest.slice(1);
  if (rest[end - 1] === '\r') end -= 1;
  return rest.slice(1, Math.max(end, 1));
}

/** Read the reply's fixed fields: a JSON header, then the delimited body. */
function parseReply(reply: string): DraftReply {
  const start = reply.indexOf(BODY_START);
  const head = reply.slice(0, Math.max(start, 0));
  let meta: {
    diagramRequested?: unknown;
    title?: unknown;
    sources?: unknown;
    diagrams?: unknown;
  };
  try {
    meta = JSON.parse(head.slice(head.indexOf('{'), head.lastIndexOf('}') + 1));
  } catch {
    throw new NoteDraftUnavailableError('model answered without the reply fields');
  }
  if (typeof meta?.diagramRequested !== 'boolean') {
    throw new NoteDraftUnavailableError('model answered without diagramRequested');
  }
  const body = start < 0 ? '' : bodyBetween(reply, start);
  if (!body.trim()) throw new NoteDraftUnavailableError('model answered without a note body');
  const offered: unknown[] = Array.isArray(meta.sources) ? meta.sources : [];
  return {
    diagramRequested: meta.diagramRequested,
    title: typeof meta.title === 'string' ? meta.title : '',
    sources: offered.flatMap((entry) => {
      const { url, title } = (entry ?? {}) as { url?: unknown; title?: unknown };
      if (typeof url !== 'string') return [];
      return [{ url, title: typeof title === 'string' ? title : undefined }];
    }),
    // An entry carrying its own fence would break out of the one the code adds.
    diagrams: (Array.isArray(meta.diagrams) ? meta.diagrams : []).flatMap((code) =>
      typeof code === 'string' && code.trim() && !code.includes('```') ? [code.trim()] : [],
    ),
    body,
  };
}

/**
 * Write the note draft.
 *
 * @param text - The request / 依頼文
 * @param conversation - The turns before it / 直前の会話
 * @returns Title, body and verified citations / タイトル・本文・確認済みの出典
 * @throws {NoteDiagramMissingError} when a requested diagram never appeared / 図が作れなかったとき
 * @throws {NoteDraftUnavailableError} when there is no usable body / 本文が得られなかったとき
 * @throws {Error} when the model call failed / AI の呼び出しが失敗したとき
 */
export async function generateNoteProposal(
  text: string,
  conversation: readonly ConversationTurn[] = [],
): Promise<NoteProposal> {
  const content = userMessage(text, conversation);
  const ask = async (retry: boolean) => {
    const response = await sendAIMessage({
      // NOTE: only the 'ollama' route hands `tools` to the CLI; 'claude' drops
      // them, and the search would be silently off.
      provider: 'ollama',
      tools: 'web',
      systemPrompt: SYSTEM_PROMPT,
      maxTokens: DRAFT_MAX_TOKENS,
      timeoutMs: DRAFT_TIMEOUT_MS,
      // The retry sends the same messages; a cached reply would repeat the miss.
      ...(retry ? { skipCache: true } : {}),
      messages: [{ role: 'user', content }],
    });
    return parseReply(response.content ?? '');
  };

  // Every other route ignores `tools`, so a URL from one of them came from memory.
  const searchable = getAuxAiMode() === 'cli' && !isLocalLLMEnabled();
  const attempt = async (retry: boolean) => {
    const draft = await ask(retry);
    const sources = searchable ? await verifySources(draft.sources) : [];
    const note = assembleNoteContent(draft.body, sources, draft.diagrams);
    const prepared = prepareNewMarkdownContent(note);
    if (!prepared.ok) throw new NoteDraftUnavailableError(`draft refused: ${prepared.reason}`);
    return { draft, sources, content: prepared.content };
  };

  // The first reply says whether a diagram was asked for; the retry cannot
  // withdraw it.
  let result = await attempt(false);
  const needsDiagram = result.draft.diagramRequested;
  if (needsDiagram && result.draft.diagrams.length === 0) {
    result = await attempt(true);
    if (result.draft.diagrams.length === 0) throw new NoteDiagramMissingError();
  }
  const { draft, sources } = result;

  logger.info(
    { offered: draft.sources.length, verified: sources.length, searchable, needsDiagram },
    'note drafted',
  );
  return {
    // No body is passed: a missing title falls back without reading the text.
    title: resolveNoteDraftTitle(draft.title, ''),
    content: result.content,
    sources,
  };
}

/**
 * The theme a note asked for on a goal's screen goes to: the goal's theme when
 * it has exactly one, otherwise none (未分類).
 *
 * @param goalId - The open goal (Project.id), if any / 開いているゴール
 * @returns The theme id or null / テーマID（未分類なら null）
 */
export async function resolveNotePlacement(goalId?: number): Promise<number | null> {
  // NOTE: an undefined projectId would drop the condition and match any theme.
  if (goalId === undefined) return null;
  const themes = await prisma.theme.findMany({
    where: { projectId: goalId, ...scopeWhere() },
    select: { id: true },
    take: 2,
  });
  return themes.length === 1 ? themes[0].id : null;
}
