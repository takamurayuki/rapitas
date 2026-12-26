/**
 * header/__tests__/header.side-nav-auth.test.tsx
 *
 * Tests what the Header hands the side nav's account button before and after
 * it mounts. The server renders with no user; a signed-in user that reaches
 * the first client render made the account button's label and name differ
 * from the server HTML (a hydration error right after signing in).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import Header from '../header';
import type { UseHeaderReturn } from '../useHeader';

let mockHeader: Partial<UseHeaderReturn>;
const sideNavProps: Array<{ user: unknown; isAuthLoading: boolean }> = [];

vi.mock('../useHeader', () => ({
  useHeader: () => mockHeader,
}));

vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ back: vi.fn(), forward: vi.fn() }),
}));

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('../header-search', () => ({ HeaderSearch: () => null }));
vi.mock('../header-toolbar', () => ({ HeaderToolbar: () => null }));
vi.mock('../restart-dialogs', () => ({ RestartDialogs: () => null }));
vi.mock('../side-nav', () => ({
  SideNav: (props: { user: unknown; isAuthLoading: boolean }) => {
    sideNavProps.push({ user: props.user, isAuthLoading: props.isAuthLoading });
    return null;
  },
}));

const signedIn = { id: 1, username: 'yuki', email: 'a@example.test', role: 'user' };

function header(hasMounted: boolean): Partial<UseHeaderReturn> {
  return {
    hideHeader: false,
    showHeader: false,
    isTaskDetailPage: false,
    isMenuOpen: false,
    setIsMenuOpen: vi.fn(),
    getShortcutLabel: () => undefined,
    isTauriEnv: false,
    hasMounted,
    user: signedIn as UseHeaderReturn['user'],
    isAuthLoading: false,
  };
}

describe('Header → side nav account state', () => {
  beforeEach(() => {
    sideNavProps.length = 0;
  });

  it('hands no user before mount, so the first client render matches the server HTML', () => {
    mockHeader = header(false);
    render(<Header />);

    expect(sideNavProps.at(-1)).toEqual({ user: null, isAuthLoading: true });
  });

  it('hands the signed-in user once mounted', () => {
    mockHeader = header(true);
    render(<Header />);

    expect(sideNavProps.at(-1)).toEqual({ user: signedIn, isAuthLoading: false });
  });
});
