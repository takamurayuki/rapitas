/**
 * header/__tests__/header-agents-menu.test.tsx
 *
 * Draws the real Header + side nav and checks that the agent menu links to the
 * supervision acceptance and test failure correlation screens.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import Header from '../header';
import type { UseHeaderReturn } from '../useHeader';
import messages from '../../../../messages/ja.json';

let mockHeader: Partial<UseHeaderReturn>;

vi.mock('../useHeader', () => ({
  useHeader: () => mockHeader,
}));

vi.mock('next/link', () => ({
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ back: vi.fn(), forward: vi.fn() }),
  usePathname: () => '/',
}));

// Resolves real Japanese copy so a missing catalog key shows up as a failure.
vi.mock('next-intl', () => ({
  useTranslations: (namespace: string) => (key: string) =>
    `${namespace}.${key}`
      .split('.')
      .reduce<unknown>(
        (node, part) => (node as Record<string, unknown> | undefined)?.[part],
        messages,
      ) ?? `${namespace}.${key}`,
}));

vi.mock('../header-search', () => ({ HeaderSearch: () => null }));
vi.mock('../header-toolbar', () => ({ HeaderToolbar: () => null }));
vi.mock('../restart-dialogs', () => ({ RestartDialogs: () => null }));
vi.mock('../side-nav-account-menu', () => ({ SideNavAccountMenu: () => null }));

const SUPERVISION = '監督の合格';
const CORRELATION = '試験の失敗の相関';

function headerState(
  expanded: string[],
  overrides: Partial<UseHeaderReturn> = {},
): Partial<UseHeaderReturn> {
  return {
    hideHeader: false,
    showHeader: false,
    isTaskDetailPage: false,
    isMenuOpen: true,
    isMenuPinned: false,
    setIsMenuOpen: vi.fn(),
    setIsMenuPinned: vi.fn(),
    menuRef: { current: null },
    expandedItems: new Set(expanded),
    toggleExpand: vi.fn(),
    user: null,
    getShortcutLabel: () => undefined,
    isTauriEnv: false,
    hasMounted: true,
    isAuthLoading: false,
    ...overrides,
  };
}

const AGENT_OPEN = ['開発', 'エージェント'];

const linkTo = (name: string) => screen.getByRole('link', { name }).getAttribute('href');

describe('Header agent menu', () => {
  it('エージェントのメニューに監督の合格と試験の失敗の相関の項目を出す', () => {
    mockHeader = headerState(AGENT_OPEN);
    render(<Header />);

    expect(linkTo(SUPERVISION)).toBe('/agents/supervision');
    expect(linkTo(CORRELATION)).toBe('/agents/test-correlation');
  });

  it('エージェントを閉じている間は2項目を出さない', () => {
    mockHeader = headerState(['開発']);
    const { rerender } = render(<Header />);

    expect(screen.queryByRole('link', { name: SUPERVISION })).toBeNull();
    expect(screen.queryByRole('link', { name: CORRELATION })).toBeNull();

    mockHeader = headerState(AGENT_OPEN);
    rerender(<Header />);
    expect(linkTo(SUPERVISION)).toBe('/agents/supervision');
  });

  it('no nav item points to /agents/pareto', () => {
    mockHeader = headerState(AGENT_OPEN);
    render(<Header />);

    const hrefs = screen.getAllByRole('link').map((link) => link.getAttribute('href'));
    // Guards against passing while the agent menu is not drawn at all.
    expect(hrefs).toContain('/agents/growth');
    expect(hrefs).not.toContain('/agents/pareto');
  });

  it('非表示から表示に変わっても2項目を出す', () => {
    mockHeader = headerState(AGENT_OPEN, { hideHeader: true });
    const { rerender } = render(<Header />);
    expect(screen.queryByRole('link', { name: SUPERVISION })).toBeNull();

    mockHeader = headerState(AGENT_OPEN);
    rerender(<Header />);

    expect(linkTo(SUPERVISION)).toBe('/agents/supervision');
    expect(linkTo(CORRELATION)).toBe('/agents/test-correlation');
  });

  it('2項目は検出漏れ学習と知識ベースの間に並ぶ', () => {
    mockHeader = headerState(AGENT_OPEN);
    render(<Header />);

    const order = [
      screen.getByRole('link', { name: '検出漏れ学習' }),
      screen.getByRole('link', { name: SUPERVISION }),
      screen.getByRole('link', { name: CORRELATION }),
      screen.getByRole('button', { name: '知識ベース' }),
    ];
    for (let i = 1; i < order.length; i++) {
      expect(order[i - 1].compareDocumentPosition(order[i])).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }
  });
});
