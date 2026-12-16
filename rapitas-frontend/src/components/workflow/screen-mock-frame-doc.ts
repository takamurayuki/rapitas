/**
 * screen-mock-frame-doc
 *
 * Builds the document shown in the large mock frame: the untrusted mock html, a
 * Content-Security-Policy that lets exactly one script run and no request leave, and that one
 * script, which reports the content height to the page. Not responsible for the list's small
 * frames (they stay script-less) or for validating the mock html (the backend does).
 */

/** `type` of the one message the frame sends. */
export const MOCK_HEIGHT_MESSAGE = 'rapitas-mock-height';

/** Tallest frame the page accepts, in px: a mock is a single screen, not a feed. */
export const MOCK_FRAME_MAX_PX = 20000;

// NOTE: Changing one character here changes the hash below. screen-mock-frame-doc.test.ts
// recomputes it, so a mismatch fails the test instead of silently blocking the script.
export const MOCK_FRAME_SCRIPT =
  "(function(){var last=0;function send(){var b=document.body;if(!b)return;var r=b.getBoundingClientRect();var m=parseFloat(getComputedStyle(b).marginBottom)||0;var h=Math.ceil(Math.max(r.bottom+window.scrollY+m,b.scrollHeight+r.top+window.scrollY));if(h===last)return;last=h;parent.postMessage({type:'rapitas-mock-height',height:h},'*');}send();window.addEventListener('load',send);if(window.ResizeObserver)new ResizeObserver(send).observe(document.body);})();";

/** base64 SHA-256 of {@link MOCK_FRAME_SCRIPT}, as the CSP `script-src` hash source needs it. */
export const MOCK_FRAME_SCRIPT_SHA256 = 'qNgrVM8ZIcvYeMGLJOxNKvJ9FjRsCkhnVmUWSEGUq4M=';

// default-src 'none': no fetch, image, font, frame or form target. Inline styles are what a mock
// is made of. Only the script with this exact hash runs; a script inside the mock html does not.
const CSP = `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${MOCK_FRAME_SCRIPT_SHA256}'`;

/**
 * Wrap a mock in the policy and the height reporter.
 *
 * Plain concatenation on purpose: the html parser puts a `<meta>` that precedes the mock's own
 * `<html>` into the head (so the policy is in force before anything of the mock is parsed), and
 * runs a `<script>` that follows `</html>` as the last child of the body.
 *
 * @param html - Untrusted mock document / 信頼しないモックのHTML
 * @returns The document for the frame's srcdoc / 枠の srcdoc に入れる文書
 */
export function buildMockFrameDoc(html: string): string {
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${CSP}">${html}<script>${MOCK_FRAME_SCRIPT}</script>`;
}

/**
 * Read a height out of a message from the frame.
 *
 * @param data - `MessageEvent.data`, untrusted / 信頼しないメッセージの中身
 * @returns The height in px, capped, or null when the message is not a height / 高さ(px)、または null
 */
export function readMockHeight(data: unknown): number | null {
  if (typeof data !== 'object' || data === null) return null;
  const { type, height } = data as { type?: unknown; height?: unknown };
  if (type !== MOCK_HEIGHT_MESSAGE || typeof height !== 'number') return null;
  if (!Number.isFinite(height) || height <= 0) return null;
  return Math.min(Math.ceil(height), MOCK_FRAME_MAX_PX);
}
