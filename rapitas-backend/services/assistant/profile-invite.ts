/**
 * ProfileInvite
 *
 * Suggests the self-introduction interview, once, to a user who has not written
 * one. Not responsible for the interview itself or for saving its result.
 */
import { AsyncResource } from 'node:async_hooks';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { recordAction } from './action-log';

const log = createLogger('assistant-profile-invite');

/** The fixed wording; the server appends it so that "once" does not rest on the model. */
export const PROFILE_INVITE_TEXT =
  '---\nよければ、自己紹介のインタビューをしませんか。選択式の質問に答えるだけで、これからの相談や計画をあなたに合わせられます。始めるときは、設定の「個人設定」にある「ラピに渡す自己紹介」で「ラピに聞いてもらう」を押してください。（このご案内は一度だけです）';

const DONE_FRAME = 'data: [DONE]\n\n';

/** Claims run one after another so two messages cannot both find no record. */
let queue: Promise<unknown> = Promise.resolve();

async function claim(): Promise<string | null> {
  try {
    // NOTE: Read directly, not through readRapiProfile: that answers null on
    // failure too, and a failed read must not look like an empty profile.
    const row = await prisma.userSettings.findFirst({ orderBy: { id: 'asc' } });
    if (row?.rapiProfile?.trim()) return null;
    const offered = await prisma.assistantAction.findFirst({
      where: { capabilityId: 'profile.invite' },
    });
    if (offered) return null;
    // Recorded before the text leaves; without a record it could repeat.
    const id = await recordAction({ capabilityId: 'profile.invite', status: 'proposed' });
    return id === null ? null : PROFILE_INVITE_TEXT;
  } catch (err) {
    log.warn({ err }, 'profile invitation could not be checked');
    return null;
  }
}

/**
 * Take the one invitation, if it is still due.
 *
 * @returns The text to show, or null. Never throws / 表示する文（不要・判定不能なら null）
 */
export function claimProfileInvite(): Promise<string | null> {
  const run = queue.then(AsyncResource.bind(claim));
  queue = run;
  return run;
}

/**
 * Append the invitation to a general-conversation reply when it is due.
 *
 * @param reply - The finished reply / 完成した返答
 * @param taskId - The task of the conversation; task talk is left alone / 紐づくタスク
 * @returns The reply, with the invitation appended at most once ever / 返答
 */
export async function withProfileInvite(reply: string, taskId?: number): Promise<string> {
  if (taskId) return reply;
  const invite = await claimProfileInvite();
  return invite ? `${reply}\n\n${invite}` : reply;
}

/**
 * Insert the invitation frame right before DONE in a general-conversation
 * stream. A stream that never reaches DONE claims nothing.
 *
 * @param stream - SSE bytes from the provider / プロバイダーの SSE
 * @param taskId - The task of the conversation; task talk is left alone / 紐づくタスク
 * @returns The stream to send / 返すストリーム
 */
export function withProfileInviteStream(stream: ReadableStream, taskId?: number): ReadableStream {
  if (taskId) return stream;
  // The stream is drained after the request scope ends; keep the caller's workspace.
  const claimHere = AsyncResource.bind(claimProfileInvite);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      async transform(chunk, controller) {
        const text = decoder.decode(chunk);
        // JSON frames escape newlines, so this only matches the real end frame.
        const at = text.indexOf(DONE_FRAME);
        const invite = at < 0 ? null : await claimHere();
        if (!invite) return controller.enqueue(chunk);
        const frame = `data: ${JSON.stringify({ content: `\n\n${invite}` })}\n\n`;
        for (const part of [text.slice(0, at), frame, text.slice(at)]) {
          if (part) controller.enqueue(encoder.encode(part));
        }
      },
    }),
  );
}
