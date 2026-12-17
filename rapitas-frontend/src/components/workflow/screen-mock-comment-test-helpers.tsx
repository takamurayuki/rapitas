/**
 * screen-mock-comment-test-helpers
 *
 * Test-only helper: leaves a place comment through the real path (click on the layer, the
 * frame's answer as a `message` event, text, Save), so tests start from what a person does.
 */
import { act, fireEvent, screen } from '@testing-library/react';
import { vi } from 'vitest';

export const FRAME_ANSWER = {
  rect: { x: 10, y: 20, w: 100, h: 30 },
  doc: { w: 600, h: 400 },
  partial: false,
  more: 0,
  elements: [{ path: [0], tag: 'div', text: 'hi', outer: '<div>hi</div>' }],
};

/** Report the frame's height, click the layer and answer the query: the box is open. */
export async function openDraft(x = 15, y = 25): Promise<void> {
  const frame = document.querySelector('iframe') as HTMLIFrameElement;
  const win = frame.contentWindow as Window;
  const post = vi.spyOn(win, 'postMessage');
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'rapitas-mock-height', height: 300 },
        source: win,
      }),
    );
  });
  await act(async () => {
    fireEvent.click(screen.getByTestId('screen-mock-comment-layer'), { clientX: x, clientY: y });
  });
  const id = (post.mock.calls[post.mock.calls.length - 1][0] as { id: number }).id;
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'rapitas-mock-answer', id, ...FRAME_ANSWER },
        source: win,
      }),
    );
  });
}

/** Open the box, type and save. */
export async function addComment(text: string, x = 15, y = 25): Promise<void> {
  await openDraft(x, y);
  fireEvent.change(screen.getByTestId('screen-mock-comment-text'), { target: { value: text } });
  fireEvent.click(screen.getByTestId('screen-mock-comment-save'));
}
