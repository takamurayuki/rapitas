/**
 * comet-strip-reader
 *
 * Test helper: reads the comets back out of the strip layers, whose drawing is
 * an SVG inside a `data:` background image and so invisible to DOM queries.
 */

/**
 * @param el - A rendered container / 描画結果
 * @returns The comet strips, back pass first / 彗星の帯（背面が先）
 */
export const strips = (el: HTMLElement): HTMLElement[] =>
  Array.from(el.querySelectorAll<HTMLElement>('[data-rapi-motion="comet"]'));

/**
 * @param strip - One strip layer / 帯の層
 * @returns Its background image parsed as SVG / 背景画像の SVG
 * @throws {Error} When the layer has no SVG data URL or it does not parse / 解析できない場合
 */
export function stripSvg(strip: HTMLElement): Element {
  const match = /url\(["']?data:image\/svg\+xml,([^"')]+)["']?\)/.exec(strip.style.backgroundImage);
  if (!match) throw new Error('no svg data URL on the strip');
  const doc = new DOMParser().parseFromString(decodeURIComponent(match[1]), 'image/svg+xml');
  if (doc.querySelector('parsererror')) throw new Error('the strip is not well-formed SVG');
  return doc.documentElement;
}

/**
 * @param strip - One strip layer / 帯の層
 * @returns The frames in strip order, each holding its four ellipses / コマの一覧
 */
export const stripFrames = (strip: HTMLElement): Element[] =>
  Array.from(stripSvg(strip).querySelectorAll('svg'));
