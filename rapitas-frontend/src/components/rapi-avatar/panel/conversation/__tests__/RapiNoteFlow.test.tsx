/**
 * RapiNoteFlow.test (task 2255)
 *
 * From a sentence in ラピ's conversation to a saved note: the route, the draft
 * card, the button, and what the notes editor then draws. The fake server
 * answers `note` only to a client that says it can draw the card, as the real
 * router does.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, renderHook, screen, fireEvent, act, configure } from '@testing-library/react';

// Lazy cards and the Markdown renderer are transformed on first use; under the
// self-verification load that takes longer than the 1 s default.
configure({ asyncUtilTimeout: 5000 });
vi.setConfig({ testTimeout: 20000 });

vi.mock('next-intl', () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}));
let pathname = '/tasks';
let search = '';
vi.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(search),
}));
const mermaid = vi.hoisted(() => ({ render: vi.fn() }));
vi.mock('mermaid', () => ({ default: { initialize: () => {}, render: mermaid.render } }));
vi.mock('../../../intake', () => ({
  TaskWatch: () => null,
  TaskIntake: () => <div data-testid="task-intake" />,
  TaskAsk: () => null,
  TaskConsult: () => null,
  TaskTidy: () => null,
  TaskRoadmap: () => null,
  taskIdFromLocation: () => null,
}));
vi.mock('../../../intake/change', () => ({ TaskChange: () => null }));
vi.mock('../../../intake/cleanup', () => ({ IdeaTidy: () => null }));
const spaces = vi.hoisted(() => ({
  spaces: [],
  currentId: null,
  currentTitle: null,
  problem: null,
  save: () => {},
  restore: async () => null,
  refresh: async () => {},
  open: async () => null,
  startNew: () => {},
}));
vi.mock('../../spaces', () => ({
  useRapiSpaces: () => spaces,
  RapiSpaceSwitcher: () => null,
}));

import { useRapiConversation } from '../useRapiConversation';
import { RapiThread } from '../RapiThread';
import { RapiAvatarPanel } from '../../RapiAvatarPanel';
import MarkdownNoteEditor from '@/components/note/markdown-note/MarkdownNoteEditor';
import { markdownToEditableHtml } from '@/components/note/markdown-note/wysiwyg/markdown-to-editable-html';
import { domToMarkdown } from '@/components/note/markdown-note/html-to-markdown';

const FENCE = '```mermaid\nflowchart LR\n  A-->B\n```';
/** The shape `assembleNoteContent` writes when nothing could be verified. */
const CONTENT = [
  '## 出典\n\n- 確かめられなかった（取得できるページがありませんでした）',
  '---',
  '## 見出し\n\n本文の説明',
  FENCE,
].join('\n\n');

const themesByGoal: Record<number, number[]> = { 1: [10], 2: [], 3: [10, 11] };
let calls: Array<{ url: string; body: Record<string, unknown> }> = [];
const callsTo = (part: string) => calls.filter((c) => c.url.includes(part));

beforeEach(() => {
  calls = [];
  pathname = '/tasks';
  search = '';
  mermaid.render.mockReset();
  mermaid.render.mockResolvedValue({ svg: '<svg data-mermaid-mock="true"></svg>' });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ url: String(url), body });
    const answer = (value: unknown) =>
      ({ ok: true, status: 200, json: async () => value }) as Response;
    if (String(url).includes('/assistant/route')) {
      const note =
        (body.acceptsIntents as string[]).includes('note') && String(body.text).includes('ノート');
      return answer({ routed: true, intent: note ? 'note' : 'create', reason: 'r' });
    }
    if (String(url).includes('/assistant/note/draft')) {
      const themes = themesByGoal[body.goalId as number] ?? [];
      return answer({
        success: true,
        draft: {
          draftId: '11111111-1111-4111-8111-111111111111',
          title: 'パイプライン処理',
          content: CONTENT,
          sources: [],
          themeId: themes.length === 1 ? themes[0] : null,
        },
      });
    }
    if (String(url).includes('/themes/')) return answer({ id: 10, name: '応用情報' });
    return answer({ success: true });
  });
});
afterEach(() => vi.unstubAllGlobals());

function Harness({ goalId }: { goalId?: number }) {
  const talk = useRapiConversation({
    hasOpenTask: false,
    greeting: 'hi',
    failedText: 'x',
    goalId,
  });
  return (
    <>
      <button type="button" onClick={() => talk.setText('図で解説してノートにまとめて')}>
        write-note
      </button>
      <button type="button" onClick={() => talk.setText('このタスクを作って')}>
        write-task
      </button>
      <button type="button" onClick={() => void talk.send()}>
        send
      </button>
      <RapiThread
        messages={talk.messages}
        sending={talk.sending}
        rethinkAsPlan={talk.rethinkAsPlan}
      />
    </>
  );
}

async function say(which: 'write-note' | 'write-task') {
  fireEvent.click(screen.getByText(which));
  await act(async () => {
    fireEvent.click(screen.getByText('send'));
  });
}

const saveButton = () => screen.findByRole('button', { name: 'rapiAvatar.note.save' });
const drawnDiagram = (root: ParentNode) =>
  vi.waitFor(() => expect(root.querySelector('[data-mermaid-mock]')).not.toBeNull(), {
    timeout: 10_000,
  });

describe('a note asked for in the conversation', () => {
  it('scene 1: a note request draws a draft with a diagram', async () => {
    const { container } = render(<Harness />);
    await say('write-note');
    await saveButton();
    await drawnDiagram(container);
    expect(container.querySelector('[data-rapi-card="note"]')).not.toBeNull();
    expect(screen.queryByTestId('task-intake')).toBeNull();
    expect(screen.queryByText('rapiAvatar.prompt.ratherPlan')).toBeNull();
  });

  it('scene 2: confirming saves a note the editor draws', async () => {
    const { unmount } = render(<Harness />);
    await say('write-note');
    fireEvent.click(await saveButton());
    await screen.findByText('rapiAvatar.note.savedStrong');
    const [commit] = callsTo('/assistant/note/commit');
    expect(commit.body.confirmed).toBe(true);
    expect(commit.body.content).toBe(CONTENT);
    unmount();

    const content = commit.body.content as string;
    const now = new Date('2026-12-23T00:00:00Z');
    const editor = render(
      <MarkdownNoteEditor
        note={{
          id: 'n1',
          title: 't',
          content,
          createdAt: now,
          updatedAt: now,
          isPinned: false,
          tags: [],
        }}
      />,
    );
    await drawnDiagram(editor.container);
    const root = document.createElement('div');
    root.innerHTML = markdownToEditableHtml(content);
    expect(domToMarkdown(root)).toContain(FENCE);
  });

  it('scene 3: writes nothing until the button is pressed', async () => {
    render(<Harness />);
    await say('write-note');
    await saveButton();
    expect(callsTo('/assistant/note/commit')).toHaveLength(0);
  });

  it('scene 4: asking for a task still opens the task card', async () => {
    render(<Harness />);
    await say('write-task');
    await screen.findByTestId('task-intake');
    expect(callsTo('/assistant/note/')).toHaveLength(0);
  });

  it('scene 5: shows unverified sources without a url', async () => {
    const { container } = render(<Harness />);
    await say('write-note');
    await screen.findByText(/確かめられなかった/);
    const card = container.querySelector('[data-rapi-card="note"]');
    expect(card?.querySelector('a')).toBeNull();
    expect(card?.textContent).not.toContain('http');
  });

  it('stamps a note request as taken on', async () => {
    const { container } = render(<Harness />);
    await say('write-note');
    await saveButton();
    expect(container.textContent).toContain('🫡');
  });
});

describe('what the note is written from', () => {
  it('clips the conversation to the draft limits', async () => {
    const { result } = renderHook(() =>
      useRapiConversation({ hasOpenTask: false, greeting: 'hi', failedText: 'x' }),
    );
    const earlier = Array.from({ length: 13 }, (_, i) => ({
      clientId: `c${i}`,
      role: 'user' as const,
      text: i === 12 ? 'あ'.repeat(8001) : `turn ${i}`,
      inHistory: true,
    }));
    act(() => result.current.prepend(earlier));
    act(() => result.current.setText('ノートにまとめて'));
    await act(async () => {
      await result.current.send();
    });
    const card = result.current.messages.find((m) => m.intent === 'note');
    const turns = card?.noteRequest?.conversation ?? [];
    expect(turns).toHaveLength(12);
    expect(turns[0].content).toBe('turn 1');
    expect(turns[11].content).toHaveLength(8000);
  });
});

describe('where the note goes', () => {
  async function saveFrom(goalId?: number) {
    render(<Harness goalId={goalId} />);
    await say('write-note');
    fireEvent.click(await saveButton());
    await screen.findByText('rapiAvatar.note.savedStrong');
    return callsTo('/assistant/note/commit')[0].body;
  }

  it('the theme of an open goal that has exactly one', async () => {
    render(<Harness goalId={1} />);
    await say('write-note');
    await screen.findByText('応用情報');
  });

  it('sends no goalId outside a goal screen', async () => {
    const body = await saveFrom(undefined);
    expect('goalId' in body).toBe(false);
    expect('goalId' in callsTo('/assistant/note/draft')[0].body).toBe(false);
    expect(callsTo('/assistant/note/draft')[0].body.conversation).toEqual([]);
  });

  it.each([2, 3])('unfiled for goal %i with zero or several themes', async (goalId) => {
    const body = await saveFrom(goalId);
    expect(body.goalId).toBe(goalId);
    expect(screen.queryByText('応用情報')).toBeNull();
  });

  it('saves to the goal that was open when asked', async () => {
    const view = render(<Harness goalId={1} />);
    await say('write-note');
    await saveButton();
    view.rerender(<Harness goalId={3} />);
    fireEvent.click(await saveButton());
    await screen.findByText('rapiAvatar.note.savedStrong');
    expect(callsTo('/assistant/note/commit')[0].body.goalId).toBe(1);
  });
});

describe('from the panel', () => {
  const placement = {
    side: 'above' as const,
    right: 24,
    bottom: 100,
    width: 448,
    tailOffsetPx: 34,
    maxHeightPx: 600,
  };

  async function askFromPanel() {
    render(<RapiAvatarPanel open onClose={() => {}} placement={placement} dark={false} />);
    const box = screen.getByRole('textbox');
    fireEvent.change(box, { target: { value: 'ノートにまとめて' } });
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' });
    });
    await saveButton();
    return callsTo('/assistant/note/draft')[0].body;
  }

  it('sends the goal id from the goal screen', async () => {
    pathname = '/goals/detail';
    search = 'id=1';
    expect((await askFromPanel()).goalId).toBe(1);
  });

  it.each(['', '0', 'abc', '1e3'])(
    'ignores a goal id that is not a positive integer (%s)',
    async (id) => {
      pathname = '/goals/detail';
      search = `id=${id}`;
      expect('goalId' in (await askFromPanel())).toBe(false);
    },
  );
});
