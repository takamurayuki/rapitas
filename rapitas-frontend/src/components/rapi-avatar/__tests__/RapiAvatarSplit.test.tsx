/**
 * RapiAvatarSplit.test
 *
 * ラピ's split view (asked 2026-11-30): laid out after the mobile app's ラピ
 * screen, switched from her panel, and on the way in she walks over from
 * where she was and hops once. What has to hold: the layout, the walk and
 * the hop (and neither under reduced motion), that switching keeps what was
 * typed, and that the choice survives a reload without needing storage.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string, vals?: Record<string, unknown>) =>
    vals ? `${ns}.${key}:${Object.values(vals).join(',')}` : `${ns}.${key}`,
}));
vi.mock('@/hooks/useDarkMode', () => ({ useDarkMode: () => ({ isDarkMode: false }) }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
  useSearchParams: () => new URLSearchParams(''),
}));
vi.mock('../state/useRapiAvatarState', () => ({
  useRapiAvatarState: () => ({ state: 'idle', agents: 1 }),
}));
vi.mock('@/components/resumable-executions/useResumableExecutions', () => ({
  useResumableExecutions: () => ({
    executions: [],
    runningCount: 0,
    interruptedCount: 0,
    resumingIds: new Set<number>(),
    dismissingIds: new Set<number>(),
    handleResume: vi.fn(),
    handleResumeAll: vi.fn(),
    handleDismiss: vi.fn(),
    formatTimeAgo: () => '1分前',
  }),
}));

import RapiAvatarHost from '../RapiAvatarHost';
import { HOP_KEYFRAMES } from '../split/useFlyFrom';

/** Every element.animate call, with the element it was made on. */
let animations: { el: Element; keyframes: Keyframe[] }[] = [];
let reducedMotion = false;

const avatarButton = () => document.querySelector('[data-rapi-avatar="true"]') as HTMLElement;
const splitToggle = () => document.querySelector('[data-rapi-split-toggle="true"]') as HTMLElement;
const splitAvatar = () => document.querySelector('[data-rapi-split-avatar="true"]');

beforeEach(() => {
  animations = [];
  reducedMotion = false;
  window.localStorage.clear();
  document.documentElement.style.removeProperty('--rapi-split-width');
  vi.stubGlobal('fetch', () =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({ total: 0, categories: [], matches: [], results: [], spaces: [] }),
    } as Response),
  );
  vi.stubGlobal(
    'matchMedia',
    (q: string) =>
      ({
        matches: reducedMotion && q.includes('reduce'),
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
  // jsdom has no Web Animations; record the calls and finish at once.
  Element.prototype.animate = function (keyframes: Keyframe[] | PropertyIndexedKeyframes | null) {
    animations.push({ el: this, keyframes: keyframes as Keyframe[] });
    return { finished: Promise.resolve(), cancel: () => {} } as unknown as Animation;
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  // @ts-expect-error -- removing the test stub restores jsdom's absence of animate
  delete Element.prototype.animate;
});

/** Open her panel and press the split toggle. */
async function enterSplit() {
  fireEvent.click(avatarButton());
  await act(async () => {
    fireEvent.click(splitToggle());
  });
}

describe('the split view', () => {
  it('shows her once at the top with her name, the conversation below, and no floating avatar', async () => {
    render(<RapiAvatarHost />);
    await enterSplit();

    const pane = document.querySelector('aside[data-rapi-pane="true"]');
    expect(pane).toBeTruthy();
    expect(splitAvatar()).toBeTruthy();
    expect(pane?.textContent).toContain('rapiAvatar.name');
    // The conversation is the pane's body, not a floating dialog.
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('region', { name: 'rapiAvatar.name' })).toBeTruthy();
    expect(screen.getByLabelText('rapiAvatar.prompt.label')).toBeTruthy();
    // She is drawn in one place only.
    expect(avatarButton()).toBeNull();
    expect(splitToggle().getAttribute('aria-pressed')).toBe('true');
    // Shown as on, in the same colours as the task detail's split toggle.
    expect(splitToggle().className).toContain('text-indigo-600');
    // No line down the pane's left edge (asked 2026-11-30).
    expect(pane?.className).not.toContain('border-l');
  });

  it('goes back to floating when the toggle is pressed again', async () => {
    render(<RapiAvatarHost />);
    await enterSplit();
    await act(async () => {
      fireEvent.click(splitToggle());
    });
    expect(document.querySelector('aside[data-rapi-pane="true"]')).toBeNull();
    expect(avatarButton()).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('walks over from where she was and hops once on arrival', async () => {
    render(<RapiAvatarHost />);
    await enterSplit();
    const onFace = animations.filter((a) => a.el === splitAvatar());
    expect(onFace).toHaveLength(2);
    expect(String(onFace[0].keyframes[0].transform)).toMatch(/^translate\(/);
    expect(onFace[1].keyframes).toEqual(HOP_KEYFRAMES);
  });

  it('walks home without a hop when switched back', async () => {
    render(<RapiAvatarHost />);
    await enterSplit();
    animations = [];
    await act(async () => {
      fireEvent.click(splitToggle());
    });
    const onDock = animations.filter((a) => a.el === avatarButton());
    expect(onDock).toHaveLength(1);
    expect(String(onDock[0].keyframes[0].transform)).toMatch(/^translate\(/);
  });

  it('neither walks nor hops under reduced motion', async () => {
    reducedMotion = true;
    render(<RapiAvatarHost />);
    await enterSplit();
    expect(animations).toHaveLength(0);
    expect(splitAvatar()).toBeTruthy();
  });

  it('keeps what was typed across the switch', async () => {
    render(<RapiAvatarHost />);
    fireEvent.click(avatarButton());
    fireEvent.change(screen.getByLabelText('rapiAvatar.prompt.label'), {
      target: { value: '書きかけの文' },
    });
    await act(async () => {
      fireEvent.click(splitToggle());
    });
    expect((screen.getByLabelText('rapiAvatar.prompt.label') as HTMLTextAreaElement).value).toBe(
      '書きかけの文',
    );
  });

  it('leaves the page room for the pane, and gives it back', async () => {
    render(<RapiAvatarHost />);
    await enterSplit();
    expect(document.documentElement.style.getPropertyValue('--rapi-split-width')).toBe('420px');
    await act(async () => {
      fireEvent.click(splitToggle());
    });
    expect(document.documentElement.style.getPropertyValue('--rapi-split-width')).toBe('0px');
  });

  it('starts under the header, measured from it (caption + header on the desktop)', async () => {
    const header = document.createElement('header');
    header.className = 'app-main-header';
    header.getBoundingClientRect = () => ({ bottom: 97 }) as DOMRect;
    document.body.appendChild(header);
    try {
      render(<RapiAvatarHost />);
      await enterSplit();
      const pane = document.querySelector('aside[data-rapi-pane="true"]') as HTMLElement;
      expect(pane.style.top).toBe('97px');
      const body = screen.getByRole('region', { name: 'rapiAvatar.name' });
      // jsdom folds the calc() it is given, so either spelling is the same edge.
      expect(body.style.top).toMatch(/^calc\((97px \+ 128px|225px)\)$/);
    } finally {
      header.remove();
    }
  });

  it('lets an open menu of the app show through, where it always opens', async () => {
    const menu = document.createElement('div');
    menu.setAttribute('data-rapi-cutout', 'true');
    menu.getBoundingClientRect = () =>
      ({ left: 1410, top: 105, width: 320, height: 400 }) as DOMRect;
    document.body.appendChild(menu);
    const proto = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      return this.matches?.('aside[data-rapi-pane="true"]')
        ? ({ left: 1500, top: 97, width: 420, height: 983 } as DOMRect)
        : proto.call(this);
    };
    try {
      render(<RapiAvatarHost />);
      await enterSplit();
      const pane = document.querySelector('aside[data-rapi-pane="true"]') as HTMLElement;
      expect(pane.style.clipPath).toContain('M0 8H230V408H0Z');
      // The menu itself is not moved.
      expect(menu.style.translate).toBe('');
      expect(menu.style.transform).toBe('');
    } finally {
      HTMLElement.prototype.getBoundingClientRect = proto;
      menu.remove();
    }
  });

  it('is remembered across a reload', async () => {
    const first = render(<RapiAvatarHost />);
    await enterSplit();
    first.unmount();
    await act(async () => {
      render(<RapiAvatarHost />);
    });
    expect(document.querySelector('aside[data-rapi-pane="true"]')).toBeTruthy();
  });

  it('still works when storage is unavailable', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    try {
      render(<RapiAvatarHost />);
      expect(avatarButton()).toBeTruthy();
      await enterSplit();
      expect(document.querySelector('aside[data-rapi-pane="true"]')).toBeTruthy();
    } finally {
      getItem.mockRestore();
      setItem.mockRestore();
    }
  });
});
