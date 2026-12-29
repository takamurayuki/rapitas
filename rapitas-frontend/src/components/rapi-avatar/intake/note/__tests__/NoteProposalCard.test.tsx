/**
 * NoteProposalCard.test (task 2255)
 *
 * The draft card on its own: what it shows while the draft is made or refused,
 * and that neither a second press nor a remount writes or drafts twice.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, configure, cleanup } from '@testing-library/react';

configure({ asyncUtilTimeout: 5000 });
vi.setConfig({ testTimeout: 20000 });

vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}));
vi.mock('mermaid', () => ({
  default: { initialize: () => {}, render: async () => ({ svg: '<svg></svg>' }) },
}));

import { NoteProposalCard, previewOrder } from '../NoteProposalCard';
import { resetNoteProposals } from '../use-note-proposal';

const CONTENT = '## 出典\n\n- 確かめられなかった\n\n---\n\n## 本文の見出し\n\n説明';
const DRAFT = {
  success: true,
  draft: { draftId: 'd1', title: '下書きの題', content: CONTENT, sources: [], themeId: 7 },
};

type Reply = { status: number; body: unknown };
let replies: Record<'draft' | 'commit' | 'theme', () => Promise<Reply>>;
let urls: string[] = [];
/** The last draft request's sentence, so the fake can refuse it as the API does. */
let sentText = '';
/** The bodies the card asked to save. */
let commits: Array<{ goalId?: number }> = [];
const count = (part: string) => urls.filter((u) => u.includes(part)).length;
const ok = async (body: unknown): Promise<Reply> => ({ status: 200, body });

beforeEach(() => {
  resetNoteProposals();
  urls = [];
  commits = [];
  replies = {
    draft: () => ok(DRAFT),
    commit: () => ok({ success: true }),
    theme: () => ok({ name: '応用情報' }),
  };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    urls.push(String(url));
    if (url.includes('/note/draft')) sentText = JSON.parse(String(init?.body)).text;
    if (url.includes('/note/commit')) commits.push(JSON.parse(String(init?.body)));
    const kind = url.includes('/note/draft')
      ? 'draft'
      : url.includes('/note/commit')
        ? 'commit'
        : 'theme';
    const reply = await replies[kind]();
    return {
      ok: reply.status < 400,
      status: reply.status,
      json: async () => reply.body,
    } as Response;
  });
});
afterEach(() => vi.unstubAllGlobals());

const card = () => (
  <NoteProposalCard clientId="c1" handedOver="ノートにまとめて" request={{ conversation: [] }} />
);
const saveButton = () => screen.findByRole('button', { name: 'rapiAvatar.note.save' });

describe('NoteProposalCard', () => {
  it('says it is drafting until the draft arrives', () => {
    replies.draft = () => new Promise<Reply>(() => {});
    render(card());
    expect(screen.getByText('rapiAvatar.note.drafting')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows the diagram failure and saves nothing', async () => {
    replies.draft = async () => ({
      status: 502,
      body: { success: false, error: 'diagram_missing' },
    });
    render(card());
    await screen.findByText('rapiAvatar.note.diagramMissing');
    expect(screen.queryByRole('button')).toBeNull();
    expect(count('/note/commit')).toBe(0);
  });

  it('shows a failure when the draft is refused', async () => {
    // The draft API takes at most 2000 characters and answers 422 past them.
    replies.draft = async () =>
      sentText.length > 2000 ? { status: 422, body: { type: 'validation' } } : ok(DRAFT);
    render(
      <NoteProposalCard
        clientId="long"
        handedOver={'あ'.repeat(2001)}
        request={{ conversation: [] }}
      />,
    );
    await screen.findByText('rapiAvatar.note.draftFailed');
    expect(sentText).toHaveLength(2001);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows a failure when the draft request does not get through', async () => {
    replies.draft = async () => Promise.reject(new TypeError('network'));
    render(card());
    await screen.findByText('rapiAvatar.note.draftFailed');
  });

  it('lets the save be retried after a failure', async () => {
    replies.commit = async () => ({ status: 500, body: { success: false } });
    render(card());
    fireEvent.click(await saveButton());
    await screen.findByText('rapiAvatar.note.saveFailed');
    replies.commit = () => ok({ success: true, alreadySaved: true });
    fireEvent.click(await saveButton());
    await screen.findByText('rapiAvatar.note.savedStrong');
    expect(count('/note/commit')).toBe(2);
  });

  it('commits once for a double press', async () => {
    render(card());
    const button = await saveButton();
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    await screen.findByText('rapiAvatar.note.savedStrong');
    expect(count('/note/commit')).toBe(1);
  });

  it('keeps the draft and the saved state across a remount', async () => {
    let release: (r: Reply) => void = () => {};
    replies.commit = () => new Promise<Reply>((resolve) => (release = resolve));
    const first = render(card());
    fireEvent.click(await saveButton());
    first.unmount();
    render(card());
    const busy = await screen.findByRole('button', { name: 'rapiAvatar.note.saving' });
    fireEvent.click(busy);
    await act(async () => release({ status: 200, body: { success: true } }));
    await screen.findByText('rapiAvatar.note.savedStrong');
    // And once more after the save has finished.
    cleanup();
    render(card());
    expect(screen.getByText('rapiAvatar.note.savedStrong')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(count('/note/draft')).toBe(1);
    expect(count('/note/commit')).toBe(1);
  });

  it('keeps the save going when the theme name arrives in the middle of it', async () => {
    let name: (r: Reply) => void = () => {};
    let commit: (r: Reply) => void = () => {};
    replies.theme = () => new Promise<Reply>((resolve) => (name = resolve));
    replies.commit = () => new Promise<Reply>((resolve) => (commit = resolve));
    render(card());
    fireEvent.click(await saveButton());
    await act(async () => name({ status: 200, body: { name: '応用情報' } }));
    // Named now, and still saving: a second press must not send another.
    expect(screen.getByText('応用情報')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'rapiAvatar.note.saving' }));
    await act(async () => commit({ status: 200, body: { success: true } }));
    await screen.findByText('rapiAvatar.note.savedStrong');
    expect(count('/note/commit')).toBe(1);
  });

  it('stays saved when the theme name arrives after the save', async () => {
    let name: (r: Reply) => void = () => {};
    replies.theme = () => new Promise<Reply>((resolve) => (name = resolve));
    render(card());
    fireEvent.click(await saveButton());
    await screen.findByText('rapiAvatar.note.savedStrong');
    await act(async () => name({ status: 200, body: { name: '応用情報' } }));
    expect(screen.getByText('rapiAvatar.note.savedStrong')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('falls back when the theme name cannot be read', async () => {
    replies.theme = async () => ({ status: 500, body: {} });
    render(card());
    await screen.findByText('rapiAvatar.note.goalTheme');
    fireEvent.click(await saveButton());
    await screen.findByText('rapiAvatar.note.savedStrong');
  });

  it('says unfiled when the draft has no theme', async () => {
    replies.draft = () => ok({ success: true, draft: { ...DRAFT.draft, themeId: null } });
    render(card());
    await screen.findByText('rapiAvatar.note.unfiled');
    expect(count('/themes/')).toBe(0);
  });

  it('shows the body before the sources', async () => {
    render(card());
    const preview = await screen.findByRole('region', { name: 'rapiAvatar.note.preview' });
    await vi.waitFor(
      () => {
        const text = preview.textContent ?? '';
        expect(text).toContain('本文の見出し');
        expect(text.indexOf('本文の見出し')).toBeLessThan(text.indexOf('出典'));
      },
      { timeout: 10_000 },
    );
    expect(preview.getAttribute('tabindex')).toBe('0');
  });
});

describe('NoteProposalCard destination goal (task 2271)', () => {
  const group = () => screen.queryByRole('group', { name: 'rapiAvatar.note.goalGroup' });
  const CANDIDATES = [
    { goalId: 3, name: '応用情報に合格', themeId: 8 },
    { goalId: 4, name: '英語の学習', themeId: null },
  ];
  const drafted = (extra: Record<string, unknown>) => () =>
    ok({ success: true, draft: { ...DRAFT.draft, ...extra } });
  const offered = drafted({ themeId: null, goalCandidates: CANDIDATES });

  it("2271 (a) names the decided goal's theme and commits its goalId", async () => {
    replies.draft = drafted({ goalId: 3 });
    render(card());
    await screen.findByText('応用情報');
    expect(group()).toBeNull();
    fireEvent.click(await saveButton());
    await screen.findByText('rapiAvatar.note.savedStrong');
    expect(commits).toMatchObject([{ goalId: 3 }]);
  });

  it.each([
    [/応用情報に合格/, 3, '応用情報'],
    [/英語の学習/, 4, 'rapiAvatar.note.unfiled'],
  ])(
    '2271 (b) asks once, commits the chosen goalId and does not ask again after a remount (%s)',
    async (name, goalId, destination) => {
      replies.draft = offered;
      const first = render(card());
      await screen.findByText('rapiAvatar.note.goalQuestion');
      expect(screen.getByText('rapiAvatar.note.unfiled')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name }));
      await screen.findByText(destination);
      expect(group()).toBeNull();
      expect(count('/note/commit')).toBe(0);
      first.unmount();
      render(card());
      expect(group()).toBeNull();
      expect(screen.getByText(destination)).toBeTruthy();
      fireEvent.click(await saveButton());
      await screen.findByText('rapiAvatar.note.savedStrong');
      expect(commits).toMatchObject([{ goalId }]);
      expect(count('/note/draft')).toBe(1);
    },
  );

  it('2271 (c) says unfiled without a theme or candidates', async () => {
    replies.draft = drafted({ themeId: null });
    render(card());
    await screen.findByText('rapiAvatar.note.unfiled');
    expect(group()).toBeNull();
  });

  it('2271 ignores a candidate pressed while saving', async () => {
    let commit: (r: Reply) => void = () => {};
    replies.draft = offered;
    replies.commit = () => new Promise<Reply>((resolve) => (commit = resolve));
    render(card());
    fireEvent.click(await saveButton());
    const candidate = screen.getByRole('button', { name: /応用情報に合格/ });
    expect((candidate as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(candidate);
    expect(group()).toBeTruthy();
    expect(count('/themes/')).toBe(0);
    await act(async () => commit({ status: 200, body: { success: true } }));
    await screen.findByText('rapiAvatar.note.savedStrong');
    expect(commits).toHaveLength(1);
    expect(commits[0].goalId).toBeUndefined();
  });
});

describe('previewOrder', () => {
  it('leaves a note without the separator as it is', () => {
    expect(previewOrder('## 本文だけ')).toBe('## 本文だけ');
    expect(previewOrder('')).toBe('');
  });

  it('splits at the first separator only', () => {
    expect(previewOrder('出典\n\n---\n\nA\n\n---\n\nB')).toBe('A\n\n---\n\nB\n\n出典');
  });
});
