/**
 * RapiLearnedCard.test
 *
 * What ラピ learned, with the user's "that's right" / "fix" / "remove". Holds
 * down that a removed item leaves the list, that every operation sends the text
 * the user was looking at, and that a failure never looks like success.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import RapiLearnedCard from './RapiLearnedCard';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://api' }));

type Item = { id: number; content: string; status: string; sourceRefs: string[] };
const item = (id: number, content = `好み${id}`, status = 'pending'): Item => ({
  id,
  content,
  status,
  sourceRefs: [`rapi_chat_message:${id}`],
});

let writes: { method: string; url: string; body: unknown }[] = [];
/** Successive GET bodies; the last one repeats. */
let lists: unknown[] = [];
/** Status every write answers with; 0 means the request itself fails. */
let writeStatus = 200;
/** When set, writes wait for it, so a second click lands while one is in flight. */
let gate: Promise<void> | null = null;

const respond = (status: number, body: unknown) =>
  ({ ok: status < 300, status, json: () => Promise.resolve(body) }) as Response;

beforeEach(() => {
  writes = [];
  lists = [{ preferences: [item(1), item(2, '好み2', 'confirmed')] }];
  writeStatus = 200;
  gate = null;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      const body = lists.length > 1 ? lists.shift() : lists[0];
      if (body instanceof Error) throw body;
      return respond(200, body);
    }
    writes.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    await gate;
    if (writeStatus === 0) throw new Error('offline');
    return respond(writeStatus, { success: writeStatus === 200 });
  });
});

afterEach(() => vi.unstubAllGlobals());

const rowOf = async (text: string) => (await screen.findByText(text)).closest('li') as HTMLElement;
const press = (row: HTMLElement, name: string) =>
  fireEvent.click(within(row).getByRole('button', { name }));
const edit = async (text: string, next: string) => {
  const row = await rowOf(text);
  press(row, 'edit');
  fireEvent.change(within(row).getByRole('textbox'), { target: { value: next } });
  press(row, 'save');
  return row;
};

describe('what it shows', () => {
  it('shows each text with its state, and not where it came from', async () => {
    const { container } = render(<RapiLearnedCard />);
    const unconfirmed = await rowOf('好み1');
    expect(within(unconfirmed).getByText('pending')).toBeTruthy();
    expect(within(unconfirmed).getByRole('button', { name: 'confirm' })).toBeTruthy();
    const confirmed = await rowOf('好み2');
    expect(within(confirmed).getByText('confirmed')).toBeTruthy();
    expect(within(confirmed).queryByRole('button', { name: 'confirm' })).toBeNull();
    expect(container.textContent).not.toContain('rapi_chat_message');
  });

  it('says so when nothing was learned, with no pager', async () => {
    lists = [{ preferences: [] }];
    render(<RapiLearnedCard />);
    expect(await screen.findByText('empty')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '5' })).toBeNull();
  });

  it.each([{ rapiProfile: '' }, null, new Error('offline')])(
    'reports a load failure, not an empty list, for %o',
    async (body) => {
      lists = [body];
      render(<RapiLearnedCard />);
      expect(await screen.findByText('loadFailed')).toBeTruthy();
      expect(screen.queryByText('empty')).toBeNull();
    },
  );
});

describe('the three operations', () => {
  it('"that\'s right" sends the text on screen and marks it confirmed', async () => {
    render(<RapiLearnedCard />);
    const row = await rowOf('好み1');
    press(row, 'confirm');
    await waitFor(() => expect(within(row).getByText('confirmed')).toBeTruthy());
    expect(writes).toEqual([
      {
        method: 'POST',
        url: 'http://api/assistant/preferences/1/confirm',
        body: { expectedContent: '好み1' },
      },
    ]);
  });

  it('"fix" sends the old and the new text and shows the new one', async () => {
    render(<RapiLearnedCard />);
    await edit('好み1', '  直した好み  ');
    // The editor holds the same words, so wait for it to close first.
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    const row = await rowOf('直した好み');
    expect(within(row).getByText('confirmed')).toBeTruthy();
    expect(writes).toEqual([
      {
        method: 'PATCH',
        url: 'http://api/assistant/preferences/1',
        body: { expectedContent: '好み1', content: '直した好み' },
      },
    ]);
  });

  it('can fix an already confirmed one, and cancel sends nothing', async () => {
    render(<RapiLearnedCard />);
    const row = await rowOf('好み2');
    press(row, 'edit');
    press(row, 'cancel');
    expect(within(row).queryByRole('textbox')).toBeNull();
    expect(writes).toHaveLength(0);
  });

  it('will not save a blank text', async () => {
    render(<RapiLearnedCard />);
    await edit('好み1', '   ');
    expect(writes).toHaveLength(0);
  });

  it.each(['好み1', '好み2'])('"remove" takes %s out of the list', async (text) => {
    render(<RapiLearnedCard />);
    press(await rowOf(text), 'remove');
    await waitFor(() => expect(screen.queryByText(text)).toBeNull());
    expect(writes).toMatchObject([
      { method: 'DELETE', url: `http://api/assistant/preferences/${text.slice(-1)}` },
    ]);
  });

  it('sends only one request while one is in flight', async () => {
    let release = () => {};
    gate = new Promise((resolve) => (release = resolve));
    render(<RapiLearnedCard />);
    const row = await rowOf('好み1');
    press(row, 'confirm');
    press(row, 'confirm');
    press(await rowOf('好み2'), 'remove');
    release();
    await waitFor(() => expect(within(row).getByText('confirmed')).toBeTruthy());
    expect(writes).toHaveLength(1);
  });
});

describe('when an operation fails', () => {
  it.each([500, 0])('keeps the row and says so (status %i)', async (status) => {
    writeStatus = status;
    render(<RapiLearnedCard />);
    press(await rowOf('好み1'), 'remove');
    expect(await screen.findByText('failed')).toBeTruthy();
    expect(screen.getByText('好み1')).toBeTruthy();
  });

  it('keeps the draft when the new text is refused', async () => {
    writeStatus = 400;
    render(<RapiLearnedCard />);
    const row = await edit('好み1', 'password');
    expect(await screen.findByText('invalid')).toBeTruthy();
    expect((within(row).getByRole('textbox') as HTMLTextAreaElement).value).toBe('password');
  });

  it.each([409, 404])('reloads and says it changed on %i', async (status) => {
    writeStatus = status;
    lists = [{ preferences: [item(1)] }, { preferences: [item(1, '変わった好み')] }];
    render(<RapiLearnedCard />);
    await edit('好み1', '直した好み');
    expect(await screen.findByText('変わった好み')).toBeTruthy();
    expect(screen.getByText('changed')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('does not keep showing the out-of-date list when the reload fails', async () => {
    writeStatus = 409;
    lists = [{ preferences: [item(1)] }, new Error('offline')];
    render(<RapiLearnedCard />);
    press(await rowOf('好み1'), 'confirm');
    expect(await screen.findByText('loadFailed')).toBeTruthy();
    expect(screen.queryByText('好み1')).toBeNull();
  });
});

describe('paging', () => {
  it('shows five at a time and steps back when the last page empties', async () => {
    lists = [{ preferences: [1, 2, 3, 4, 5, 6].map((id) => item(id)) }];
    render(<RapiLearnedCard />);
    await screen.findByText('好み1');
    expect(screen.getAllByRole('listitem')).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: '2' }));
    press(await rowOf('好み6'), 'remove');
    expect(await screen.findByText('好み1')).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(5);
  });
});
