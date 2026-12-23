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
import { NOTE_PARTS_FORMAT_RULES } from '../../notes/note-format-rules';
import { prepareNewMarkdownContent } from '../../notes/inline-html';
import { themeScopeWhere } from '../../notes/placement/placement-scope';
import { parseReply, type DraftReply } from './note-reply';
import { assembleNoteContent, verifySources, type NoteSourceLink } from './note-sources';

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

/** What a draft's web search came to, for the audit row. */
export interface NoteSearchStats {
  /** URLs the reply offered as sources. */
  offered: number;
  /** Of those, the pages the server could fetch. */
  verified: number;
  /** Whether this configuration can search the web at all. */
  searchable: boolean;
}

/** A diagram was asked for and two attempts produced none. */
export class NoteDiagramMissingError extends Error {
  constructor() {
    super('the draft has no mermaid diagram');
    this.name = 'NoteDiagramMissingError';
  }
}

// NOTE: WebSearch is a deferred tool in the CLI: allowing it is not enough, the
// model has to load it through ToolSearch first, and does so only when told to.
const SYSTEM_PROMPT = `あなたは rapitas のアシスタント「ラピ」です。
依頼と直前の会話をもとに、後から読み返して学べるノート（教材）を書きます。

守ること:
1. 内容に合わせて、見出し・箇条書き・表・コードを使う。
2. ノートは順に並んだ部品で書く。説明は @@MARKDOWN の部品、図は @@MERMAID の部品にし、図はその説明の直後に置く。
3. markdown の部品に mermaid を書かない。mermaid の部品には図のコードだけを書き、\`\`\` は付けない。
4. 依頼が図を求めていれば diagramRequested を true にして mermaid の部品を1つ以上入れる。図を断っているか、求めていなければ false。
5. markdown の部品で開いたコードブロックは、同じ部品の中で必ず閉じる。
6. ウェブを検索できる場合は、書く前に必ず ToolSearch（query は select:WebSearch,WebFetch）で WebSearch を読み込み、WebSearch で検索して内容を確かめる。
7. 実際に参照したページだけを sources に書く。確かめられないときは空の配列にする。記憶から URL を作らない。
8. 本文に URL や、このノートの出典一覧は書かない。出典はシステムが sources から付ける。
9. 全体をコードブロックで囲まず、次の形だけで答える。META は1行の JSON。部品は区切り行（@@MARKDOWN か @@MERMAID だけの行）で始めて、必要な数だけ順に並べ、最後の行に @@END を置く:

META: {"diagramRequested": true, "title": "30字以内の日本語", "sources": [{"url": "https://...", "title": "ページの題名"}]}
@@MARKDOWN
<説明>
@@MERMAID
flowchart LR
  A --> B
@@MARKDOWN
<次の説明>
@@END

${NOTE_PARTS_FORMAT_RULES}`;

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

/**
 * The request and the turns before it, as the model reads them.
 *
 * @param text - The request / 依頼文
 * @param conversation - The turns before it / 直前の会話
 * @returns The user message / モデルに渡す本文
 */
export function userMessage(text: string, conversation: readonly ConversationTurn[]): string {
  const turns = recentTurns(conversation)
    .map((t) => `${t.role === 'user' ? '利用者' : 'ラピ'}: ${t.content}`)
    .join('\n\n');
  return [turns ? `直前の会話:\n${turns}` : '', `依頼:\n${text}`].filter(Boolean).join('\n\n');
}

/**
 * Write the note draft.
 *
 * @param text - The request / 依頼文
 * @param conversation - The turns before it / 直前の会話
 * @param report - Told the search counts as they become known, so a failed draft has them too / 検索の件数の通知先
 * @returns Title, body and verified citations / タイトル・本文・確認済みの出典
 * @throws {NoteDiagramMissingError} when a requested diagram never appeared / 図が作れなかったとき
 * @throws {NoteDraftUnavailableError} when there is no usable body / 本文が得られなかったとき
 * @throws {Error} when the model call failed / AI の呼び出しが失敗したとき
 */
export async function generateNoteProposal(
  text: string,
  conversation: readonly ConversationTurn[] = [],
  report: (stats: NoteSearchStats) => void = () => {},
): Promise<NoteProposal> {
  const content = userMessage(text, conversation);
  const ask = async (retry: boolean): Promise<DraftReply> => {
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
  report({ offered: 0, verified: 0, searchable });
  const attempt = async (retry: boolean) => {
    const draft = await ask(retry);
    const sources = searchable ? await verifySources(draft.sources) : [];
    report({ offered: draft.sources.length, verified: sources.length, searchable });
    const note = assembleNoteContent(draft.blocks, sources);
    const prepared = prepareNewMarkdownContent(note);
    if (!prepared.ok) throw new NoteDraftUnavailableError(`draft refused: ${prepared.reason}`);
    return { draft, sources, content: prepared.content };
  };

  // The first reply says whether a diagram was asked for; the retry cannot
  // withdraw it.
  let result = await attempt(false);
  const needsDiagram = result.draft.diagramRequested;
  const lacksDiagram = () => !result.draft.blocks.some((block) => block.type === 'mermaid');
  if (needsDiagram && lacksDiagram()) {
    result = await attempt(true);
    if (lacksDiagram()) throw new NoteDiagramMissingError();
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
    where: { projectId: goalId, ...themeScopeWhere() },
    select: { id: true },
    take: 2,
  });
  return themes.length === 1 ? themes[0].id : null;
}
