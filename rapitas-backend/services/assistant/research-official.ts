/**
 * research-official
 *
 * Looks an exam's schedule up on the official site only. The backend fetches
 * fixed pages itself and a model with no tools picks passages out of them, so
 * where the request goes is decided by code, not by the model. Keeps the rule
 * of `research.ts`: no source, no value; anything unconfirmed stays empty.
 *
 * NOTE(security): nothing about the user or the request is sent to the site —
 * only the fixed URLs and the fetcher's User-Agent.
 */
import { sendAIMessage } from '../../utils/ai-client';
import { createLogger } from '../../config/logger';
import { fetchPage, type PageFetchDeps, type PageResult } from '../ai/page-reading/page-fetcher';
import { extractJson } from './roadmap-resolve';
import { isQuoted, nameKey, readPeriod, subjectKey, type Period } from './official-period';

const logger = createLogger('assistant-research-official');

/** Hosts a lookup may reach, compared whole. */
const OFFICIAL_HOSTS = new Set(['www.ipa.go.jp', 'ipa.go.jp']);

/** Pages read for an exam: schedule, the two notices about the new system, how to apply. */
export const OFFICIAL_PAGES = [
  'https://www.ipa.go.jp/shiken/2026/ap_koudo_sc_kikan.html',
  'https://www.ipa.go.jp/shiken/minaoshi/index.html',
  'https://www.ipa.go.jp/shiken/syllabus/henkou/2026/20261222.html',
  'https://www.ipa.go.jp/shiken/2026/r08kou_exam.html',
] as const;

const EXTRACT_TIMEOUT_MS = 60_000;
const MAX_QUOTE = 200;
const MAX_SUBJECT = 40;

/** A period with the page that states it. */
export interface OfficialPeriod extends Period {
  sourceUrl: string;
}

/** What the official pages established; an absent field was not confirmed. */
export interface ExamFacts {
  application?: OfficialPeriod;
  /** Spans every sitting (科目A・B): the end is the latest one. */
  exam?: OfficialPeriod;
  /** Each subject's own period, held only when two or more subjects were read. */
  sittings?: (OfficialPeriod & { subject: string })[];
  /** Where the page says a thing to obtain is published. */
  materials?: { name: string; quote: string; sourceUrl: string }[];
  finalRound?: { quote: string; sourceUrl: string };
  /** A rule of the reservation made when applying, e.g. both subjects at once. */
  booking?: { quote: string; sourceUrl: string };
}

const SYSTEM_PROMPT = `あなたは公式ページの本文から、指定された試験の記述をそのまま抜き出す係です。
- quote はページの本文を**一字も変えずに**書き写す。要約、言い換え、日付の換算をしない。
- 指定された試験区分と回（前期・後期）の記述だけを選ぶ。別の区分や別の回は選ばない。
- application は申込受付期間。開始日と終了日の両方を含む部分を抜き出す。
- exam は試験の実施期間。科目ごとに分かれていれば全て並べ、subject に「科目A」の形で科目を書く。分かれていなければ null。
- materials は「入手物」に挙げた物の公開先・入手先を述べる記述。name は挙げられた名前をそのまま書く。
- finalRound は、指定された回が現行の試験制度で最後だと分かる記述（新制度への移行の告知）。
- booking は申込みのときの予約の決まり（複数の科目を同時に予約する等）の記述。
- 本文に無いもの、分からないものは null。page はページの番号。

出力は JSON オブジェクトのみ:
{
  "application": { "page": number, "quote": string } | null,
  "exam": [{ "page": number, "quote": string, "subject": string | null }],
  "materials": [{ "name": string, "page": number, "quote": string }],
  "finalRound": { "page": number, "quote": string } | null,
  "booking": { "page": number, "quote": string } | null
}`;

/**
 * Whether a lookup may send a request to this address.
 *
 * @param url - The address about to be requested / 送信しようとする URL
 * @returns true only for https on a listed host, no port or credentials / 許可先なら true
 */
export function isOfficialUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.protocol === 'https:' &&
      OFFICIAL_HOSTS.has(u.hostname) &&
      !u.port &&
      !u.username &&
      !u.password
    );
  } catch {
    return false;
  }
}

/**
 * Read one page, refusing any hop that leaves the official list.
 *
 * @param url - The page to read / 読むページ
 * @param deps - Injectable fetch, DNS and time limit / 差し替え用
 * @returns The page; unread when the address or a redirect is not allowed / 読み取り結果
 */
export function fetchOfficialPage(url: string, deps: PageFetchDeps = {}): Promise<PageResult> {
  // NOTE: Checked inside fetch, which runs for the first request and every redirect.
  const guarded = (async (input: URL, init?: RequestInit) => {
    if (!isOfficialUrl(input.toString())) throw new Error('not an official address');
    return (deps.fetchImpl ?? fetch)(input, init);
  }) as typeof fetch;
  return fetchPage(url, { ...deps, fetchImpl: guarded });
}

interface Page {
  url: string;
  body: string;
}

/** The passage and its source, only when that page really says it. */
function quoted(raw: unknown, pages: Page[]): { quote: string; sourceUrl: string } | null {
  const item = (raw ?? {}) as { page?: unknown; quote?: unknown };
  if (typeof item.page !== 'number' || typeof item.quote !== 'string') return null;
  const page = pages[item.page - 1];
  if (!page || !isQuoted(item.quote, page.body)) return null;
  return { quote: item.quote.trim(), sourceUrl: page.url };
}

/** Every readable period among one entry or a list of them, with its subject if named. */
function periods(raw: unknown, pages: Page[]): (OfficialPeriod & { subject?: string })[] {
  return (Array.isArray(raw) ? raw : [raw]).flatMap((entry) => {
    const found = quoted(entry, pages);
    const period = found && readPeriod(found.quote);
    if (!period) return [];
    const { subject } = entry as { subject?: unknown };
    const label = typeof subject === 'string' ? subject.trim().slice(0, MAX_SUBJECT) : '';
    return [{ ...period, sourceUrl: found.sourceUrl, ...(label ? { subject: label } : {}) }];
  });
}

/** One period from several: the earliest start, and the latest end with its source. */
function span(list: OfficialPeriod[]): OfficialPeriod {
  const { end, sourceUrl } = list.reduce((a, b) => (b.end > a.end ? b : a));
  return { start: list.map((p) => p.start).sort()[0], end, sourceUrl };
}

/** Each subject's period, or undefined unless the page tells two subjects apart. */
function bySubject(list: (OfficialPeriod & { subject?: string })[]): ExamFacts['sittings'] {
  const groups = new Map<string, (OfficialPeriod & { subject: string })[]>();
  for (const { subject, ...period } of list) {
    if (!subject) continue;
    const key = subjectKey(subject);
    groups.set(key, [...(groups.get(key) ?? []), { ...period, subject }]);
  }
  if (groups.size < 2) return undefined;
  return [...groups.values()].map((group) => ({ ...span(group), subject: group[0].subject }));
}

/** The publication passages for the things asked about, one each, checked against the page. */
function publications(raw: unknown, pages: Page[], asked: string[]): ExamFacts['materials'] {
  const entries: unknown[] = Array.isArray(raw) ? raw : [];
  const found = asked.flatMap((name) => {
    for (const entry of entries) {
      const { name: said } = (entry ?? {}) as { name?: unknown };
      if (typeof said !== 'string' || nameKey(said) !== nameKey(name)) continue;
      const passage = quoted(entry, pages);
      if (passage) {
        return [{ ...passage, name, quote: passage.quote.slice(0, MAX_QUOTE) }];
      }
    }
    return [];
  });
  return found.length > 0 ? found : undefined;
}

function believe(raw: Record<string, unknown>, pages: Page[], obtain: string[]): ExamFacts {
  const facts: ExamFacts = {};
  const sat = periods(raw.exam, pages);
  if (sat.length > 0) facts.exam = span(sat);
  const split = bySubject(sat);
  if (split) facts.sittings = split;
  const materials = publications(raw.materials, pages, obtain);
  if (materials) facts.materials = materials;
  const [application] = periods(raw.application, pages);
  // An application that opens after the sittings end belongs to another round.
  if (application && !(facts.exam && application.start > facts.exam.end)) {
    const { start, end, sourceUrl } = application;
    facts.application = { start, end, sourceUrl };
  }
  for (const field of ['finalRound', 'booking'] as const) {
    const found = quoted(raw[field], pages);
    if (found) facts[field] = { ...found, quote: found.quote.slice(0, MAX_QUOTE) };
  }
  return facts;
}

/**
 * Look an exam up on the official pages. Never throws.
 *
 * @param examName - The exam and round, from the draft / 試験名と回
 * @param deps - Injectable fetch, DNS and time limit / 差し替え用
 * @param obtain - Things whose publication is looked for / 公開先を探す入手物の名前
 * @returns What was confirmed; empty when nothing was / 確かめられた値
 */
export async function researchOfficialExam(
  examName: string,
  deps: PageFetchDeps = {},
  obtain: string[] = [],
): Promise<ExamFacts> {
  try {
    // Promise.all keeps list order, so page numbers do not depend on who answered first.
    const read = await Promise.all(OFFICIAL_PAGES.map((url) => fetchOfficialPage(url, deps)));
    const pages = read.flatMap((p) => (p.body ? [{ url: p.finalUrl ?? p.url, body: p.body }] : []));
    if (pages.length === 0) return {};

    const response = await sendAIMessage({
      provider: 'ollama',
      systemPrompt: SYSTEM_PROMPT,
      maxTokens: 2048,
      timeoutMs: EXTRACT_TIMEOUT_MS,
      messages: [
        {
          role: 'user',
          content: [
            `試験: ${examName}`,
            ...(obtain.length > 0 ? [`入手物: ${obtain.join('、')}`] : []),
            ...pages.map((p, i) => `--- ページ ${i + 1} ---\n${p.body}`),
          ].join('\n\n'),
        },
      ],
    });
    const raw = extractJson<Record<string, unknown>>(response.content);
    return raw ? believe(raw, pages, obtain) : {};
  } catch (err) {
    logger.info({ err }, 'official lookup unavailable');
    return {};
  }
}
