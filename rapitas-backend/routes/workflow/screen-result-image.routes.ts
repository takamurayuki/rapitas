/**
 * screen-result-image routes
 *
 * GET /workflow/tasks/:taskId/screen-result/:name — the finished-screen screenshot the result
 * check shows (#1977). `name` is `result` or `result-dark`; nothing else is readable here.
 * Thin layer over services/workflow/screen-mock/screen-mock-result-image.ts.
 */
import { Elysia } from 'elysia';
import { isValidEntityId } from '../../utils/common/id-validation';
import {
  readResultImage,
  isResultImageName,
  type ResultImageIo,
} from '../../services/workflow/screen-mock/screen-mock-result-image';

/**
 * Serve one screenshot.
 *
 * @param params - Raw URL params / URL のパラメータ
 * @param set - Elysia response setter (status and headers) / 応答の設定
 * @param io - File operations (tests) / ファイル操作
 * @returns The PNG, or a small JSON error body / 画像またはエラー本文
 */
export async function serveResultImage(
  params: { taskId: string; name: string },
  set: { status?: number | string; headers: Record<string, string | number> },
  io?: ResultImageIo,
): Promise<Response | { success: false; error: string }> {
  // The name is judged before anything else, so a bad name never reaches the file system.
  if (!isResultImageName(params.name)) {
    set.status = 400;
    return { success: false, error: 'invalid name' };
  }
  if (!isValidEntityId(params.taskId)) {
    set.status = 404;
    return { success: false, error: 'not found' };
  }
  const result = await readResultImage(Number(params.taskId), params.name, io);
  if (result.kind === 'too_large') {
    set.status = 413;
    return { success: false, error: 'image too large' };
  }
  if (result.kind === 'not_png') {
    set.status = 415;
    return { success: false, error: 'not a png' };
  }
  if (result.kind !== 'ok') {
    set.status = result.kind === 'bad_name' ? 400 : 404;
    return { success: false, error: result.kind === 'bad_name' ? 'invalid name' : 'not found' };
  }
  // NOTE: no-store — a fixed round gets a new image at the same path.
  return new Response(new Uint8Array(result.bytes), {
    status: 200,
    headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' },
  });
}

const screenResultImageRoutes = new Elysia({ prefix: '/workflow' }).get(
  '/tasks/:taskId/screen-result/:name',
  async (ctx) =>
    serveResultImage(
      ctx.params as { taskId: string; name: string },
      ctx.set as unknown as { status?: number | string; headers: Record<string, string | number> },
    ),
);

export default screenResultImageRoutes;
