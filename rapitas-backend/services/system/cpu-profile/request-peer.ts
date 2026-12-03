/**
 * request-peer
 *
 * Remembers the socket address each request arrived from, so a route behind
 * the workspace front door can tell a direct loopback caller from a relayed
 * one. The inner app does not listen, so its own `server` cannot answer this.
 */

const peers = new WeakMap<Request, string>();

/**
 * Record the socket address a request came from (no-op for null).
 *
 * @param request - The incoming request / 受信したリクエスト
 * @param address - Socket peer address, or null when unknown / 接続元アドレス
 */
export function recordRequestPeer(request: Request, address: string | null | undefined): void {
  if (address) peers.set(request, address);
}

/**
 * The recorded socket address of a request.
 *
 * @param request - The request the route received / ルートが受けたリクエスト
 * @returns The address, or null when nothing was recorded / 接続元、記録が無ければ null
 */
export function getRequestPeer(request: Request): string | null {
  return peers.get(request) ?? null;
}
