/**
 * ScreenMockFrame.test
 *
 * Pins how the large mock frame takes its height: from the frame's own report, from nobody
 * else, a bounded number of times, and by the old page-by-page growth when no report comes.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ScreenMockFrame, VIEWER_SANDBOX } from './ScreenMockFrame';
import { MOCK_FRAME_SCRIPT } from './screen-mock-frame-doc';

const frame = () => screen.getByTestId('screen-mock-viewer-frame') as HTMLIFrameElement;
const box = () => screen.getByTestId('screen-mock-viewer-scroll');

function report(height: unknown, source: MessageEventSource | null = frame().contentWindow) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', { data: { type: 'rapitas-mock-height', height }, source }),
    );
  });
}

function reachBottom() {
  Object.defineProperty(box(), 'clientHeight', { value: 510, configurable: true });
  Object.defineProperty(box(), 'scrollHeight', { value: 1200, configurable: true });
  box().scrollTop = 690;
  fireEvent.scroll(box());
}

describe('ScreenMockFrame', () => {
  it('runs scripts in the frame but never shares the page origin', () => {
    render(<ScreenMockFrame title="t" html="<p>x</p>" />);
    expect(VIEWER_SANDBOX).toBe('allow-scripts');
    expect(frame().getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame().hasAttribute('inert')).toBe(true);
  });

  it('gives the frame the mock wrapped in the policy and the reporter', () => {
    render(<ScreenMockFrame title="t" html="<p>案</p>" />);
    const doc = frame().getAttribute('srcdoc') ?? '';
    expect(doc).toContain('Content-Security-Policy');
    expect(doc).toContain('<p>案</p>');
    expect(doc).toContain(MOCK_FRAME_SCRIPT);
  });

  it('takes the height its own frame reports', () => {
    render(<ScreenMockFrame title="t" html="<p>x</p>" />);
    expect(frame().style.height).toBe('1200px');
    report(432);
    expect(frame().style.height).toBe('432px');
  });

  it('ignores a height reported by anything but its own frame', () => {
    render(<ScreenMockFrame title="t" html="<p>x</p>" />);
    report(432, window);
    report(432, null);
    expect(frame().style.height).toBe('1200px');
  });

  it('ignores a message that is not a height', () => {
    render(<ScreenMockFrame title="t" html="<p>x</p>" />);
    report('432');
    report(-1);
    expect(frame().style.height).toBe('1200px');
  });

  it('stops growing at the bottom once the height is known', () => {
    render(<ScreenMockFrame title="t" html="<p>x</p>" />);
    report(900);
    reachBottom();
    reachBottom();
    expect(frame().style.height).toBe('900px');
  });

  it('still grows page by page when no height was ever reported', () => {
    render(<ScreenMockFrame title="t" html="<p>x</p>" />);
    reachBottom();
    expect(frame().style.height).toBe('2400px');
  });

  it('accepts a bounded number of reports, so a mock sized to the viewport cannot grow forever', () => {
    render(<ScreenMockFrame title="t" html="<p>x</p>" />);
    for (let i = 1; i <= 12; i++) report(1000 + i * 60);
    expect(frame().style.height).toBe('1300px');
  });
});
