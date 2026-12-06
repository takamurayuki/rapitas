'use client';

/**
 * MessageBubble
 *
 * One line of the task consult chat: the user's words (plain, with the 👌
 * read stamp once her answer came back), her Markdown reply at chat density
 * with its action buttons, tier badge and top-right copy icon, or the pending
 * note of an action.
 * Split out of CopilotChatComponents to keep that file under 300 lines.
 */
import { useTranslations } from 'next-intl';
import { Loader2, Play } from 'lucide-react';
import type { CopilotMessage } from './useCopilotChat';
import type { AnalysisData } from './copilot-chat-types';
import { MarkdownView } from '../markdown/MarkdownView';
import { ReceivedStamp, stampGlyphFor } from '@/components/ui/chat';
import { AnalysisResultCard, TierBadge } from './CopilotChatComponents';
import { SaveToNoteButton } from './SaveToNoteButton';
import { CopyReplyButton } from './CopyReplyButton';
import { NoteReferenceChips } from '@/components/note-references';

/**
 * Single chat message bubble with optional action buttons.
 *
 * @param msg - the line to show / 表示する発言
 * @param onAction - runs one of the reply's action buttons / 返答の操作ボタンの実行
 * @param saveNote - when set, a text reply offers "ノートに保存", linked to this task / 指定時は文章の返答に「ノートに保存」を出す
 */
export function MessageBubble({
  msg,
  onAction,
  saveNote,
}: {
  msg: CopilotMessage;
  onAction?: (action: string, params?: Record<string, unknown>) => void;
  saveNote?: { taskId?: number };
}) {
  const tc = useTranslations('copilot.chatFeel');
  const isUser = msg.role === 'user';
  const isSystem = msg.role === 'system';

  // NOTE: system lines are the pending notes of an action or the
  // retrospective ("分析中..." etc.); they name the work under way, so they
  // keep their pill and spinner. The plain chat wait is the typing dots in
  // CopilotChatPanel.
  if (isSystem) {
    return (
      <div className="flex justify-center mb-3">
        <div className="flex items-center gap-2 rounded-full bg-indigo-50 px-4 py-1.5 text-xs text-indigo-600 dark:bg-indigo-900/30 dark:text-indigo-300">
          <Loader2 className="h-3 w-3 animate-spin" />
          {msg.content}
        </div>
      </div>
    );
  }

  const isAnalysis = msg.actionData?.type === 'analyze' && msg.actionData.data;
  // Only ラピ's text replies; structured results (the analysis card) are not notes.
  // `content` can be missing on an action result, so it is not trusted to be a string.
  const isTextReply = !isUser && !isAnalysis && (msg.content ?? '').trim() !== '';
  const showSave = !!saveNote && isTextReply;

  return (
    <div className={`flex ${isUser ? 'justify-end' : 'justify-start'} mb-3`}>
      <div
        className={`relative max-w-[92%] sm:max-w-[85%] rounded-xl px-3.5 py-2.5 text-sm leading-relaxed ${isUser ? 'bg-indigo-600 text-white' : 'bg-zinc-100 text-zinc-800 dark:bg-zinc-800 dark:text-zinc-200'}`}
      >
        {isAnalysis ? (
          <AnalysisResultCard data={msg.actionData!.data as AnalysisData} onAction={onAction} />
        ) : isUser ? (
          // User input is plain text, not markdown.
          <p className="whitespace-pre-wrap">{msg.content}</p>
        ) : (
          // Assistant content (incl. the retrospective) is markdown — set at
          // chat density so headings and margins fit the bubble.
          // NOTE: the copy icon gets room above the text (pt-4), not beside
          // it, so the text keeps its width and wrapping (nav74).
          <div className={isTextReply ? 'pt-4' : undefined}>
            <MarkdownView content={msg.content} density="chat" />
          </div>
        )}
        {/* The notes she was given for this reply, under it (nav78 §2.5). */}
        {isTextReply && <NoteReferenceChips references={msg.references} />}
        {isTextReply && <CopyReplyButton text={msg.content} className="absolute right-1 top-1" />}
        {/* Read once her answer came back (nav63); never on a failed send. */}
        {isUser && msg.readAs && !msg.failed && (
          <ReceivedStamp label={tc('received')} glyph={stampGlyphFor(msg.readAs)} />
        )}
        {!isUser && !isAnalysis && (
          <div className="mt-2 flex items-center justify-between">
            {((msg.actions && msg.actions.length > 0) || showSave) && (
              <div className="flex flex-wrap items-center gap-1">
                {msg.actions?.map((action, i) => (
                  <button
                    key={i}
                    onClick={() => onAction?.(action.type, action.params)}
                    className="inline-flex items-center gap-1 rounded-md bg-indigo-100 px-2 py-0.5 text-[11px] font-medium text-indigo-700 hover:bg-indigo-200 dark:bg-indigo-900/40 dark:text-indigo-300 dark:hover:bg-indigo-900/60"
                  >
                    <Play className="h-2.5 w-2.5" />
                    {action.label}
                  </button>
                ))}
                {showSave && <SaveToNoteButton answer={msg.content} taskId={saveNote.taskId} />}
              </div>
            )}
            <TierBadge tier={msg.tier} cached={msg.cached} model={msg.model} />
          </div>
        )}
      </div>
    </div>
  );
}
