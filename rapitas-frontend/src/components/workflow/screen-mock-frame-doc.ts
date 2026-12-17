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
// The script draws nothing: it reports its height and answers two queries from its parent
// (which element is at a point, which elements a rectangle takes in). A point means the
// element painted on top there (elementFromPoint), so a covered element is never picked. Coordinates are
// document coordinates; the frame is as tall as its content, so they equal frame pixels.
export const MOCK_FRAME_SCRIPT = [
  "(function(){var last=0;function send(){var b=document.body;if(!b)return;var r=b.getBoundingClientRect();var m=parseFloat(getComputedStyle(b).marginBottom)||0;var h=Math.ceil(Math.max(r.bottom+window.scrollY+m,b.scrollHeight+r.top+window.scrollY));if(h===last)return;last=h;parent.postMessage({type:'rapitas-mock-height',height:h},'*');}send();window.addEventListener('load',send);if(window.ResizeObserver)new ResizeObserver(send).observe(document.body);",
  "var MAXN=10;function num(v){return typeof v==='number'&&isFinite(v)&&v>=0;}",
  'function R(e){var r=e.getBoundingClientRect();return{x:r.left+window.scrollX,y:r.top+window.scrollY,w:r.width,h:r.height};}',
  'function inside(a,b){return a.x>=b.x-0.5&&a.y>=b.y-0.5&&a.x+a.w<=b.x+b.w+0.5&&a.y+a.h<=b.y+b.h+0.5;}',
  'function path(el){var p=[];while(el&&el!==document.body){p.unshift(Array.prototype.indexOf.call(el.parentNode.children,el));el=el.parentNode;}return p;}',
  "function info(el){return{path:path(el),tag:el.tagName.toLowerCase().replace(/[^a-z0-9]/g,'').slice(0,12)||'div',text:(el.textContent||'').replace(/\\s+/g,' ').trim().slice(0,80),outer:el.outerHTML.slice(0,200)};}",
  'function box(r){return{x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.w),h:Math.round(r.h)};}',
  "function all(){return Array.prototype.filter.call(document.body.querySelectorAll('*'),function(e){return e.tagName!=='SCRIPT';});}",
  "function reply(id,rect,els,partial){var d=document.documentElement;parent.postMessage({type:'rapitas-mock-answer',id:id,rect:box(rect),doc:{w:Math.max(d.scrollWidth,d.clientWidth),h:Math.max(d.scrollHeight,d.clientHeight)},partial:partial,more:Math.max(0,els.length-MAXN),elements:els.slice(0,MAXN).map(info)},'*');}",
  'function atPoint(id,x,y){var best=document.elementFromPoint(x-window.scrollX,y-window.scrollY);if(best&&(best.tagName==="SCRIPT"||!document.body.contains(best)))best=null;if(!best){best=document.body;var area=Infinity;all().forEach(function(e){var r=R(e);if(r.w>0&&r.h>0&&x>=r.x&&x<=r.x+r.w&&y>=r.y&&y<=r.y+r.h&&r.w*r.h<=area){best=e;area=r.w*r.h;}});}reply(id,R(best),[best],false);}',
  "function inRect(id,q){var c=all().filter(function(e){var r=R(e);return r.w>0&&r.h>0&&inside(r,q);});var top=c.filter(function(e){return!c.some(function(o){return o!==e&&o.contains(e);});});if(top.length){reply(id,q,top,false);return;}var cur=document.body,next;do{next=null;Array.prototype.forEach.call(cur.children,function(ch){if(!next&&ch.tagName!=='SCRIPT'&&inside(q,R(ch)))next=ch;});if(next)cur=next;}while(next);reply(id,q,[cur],true);}",
  "window.addEventListener('message',function(e){if(e.source!==parent)return;var d=e.data;if(!d||d.type!=='rapitas-mock-query'||typeof d.id!=='number'||!isFinite(d.id))return;if(d.kind==='point'&&num(d.x)&&num(d.y))atPoint(d.id,d.x,d.y);else if(d.kind==='rect'&&num(d.x)&&num(d.y)&&num(d.w)&&num(d.h)&&d.w>0&&d.h>0)inRect(d.id,{x:d.x,y:d.y,w:d.w,h:d.h});});",
  '})();',
].join('');

/** `type` of the queries the page sends the frame script. */
export const MOCK_QUERY_MESSAGE = 'rapitas-mock-query';

/** base64 SHA-256 of {@link MOCK_FRAME_SCRIPT}, as the CSP `script-src` hash source needs it. */
export const MOCK_FRAME_SCRIPT_SHA256 = 'uyHYdbKmEwCJgVrA/LC+rNw2tqewetjEWDfH+Zv1j7o=';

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
