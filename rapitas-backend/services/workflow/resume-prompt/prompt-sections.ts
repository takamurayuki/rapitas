/**
 * Prompt Sections
 *
 * Collects the parts a phase prompt is assembled from and splits the finished
 * prompt back into them, so a resumed session can be sent only what changed.
 * Does not hash, compare or persist anything (see resume-prompt-body / -select).
 */

/** How a part is treated when a session is resumed. */
export type SectionPolicy = 'always' | 'on_change' | 'replace';

/** One part of an assembled prompt. */
export interface PromptSection {
  key: string;
  /** Exact substring of the assembled prompt, including its own separators and heading. */
  text: string;
  policy: SectionPolicy;
  /** Sent instead of `text` on resume when policy is `replace`. */
  substitute?: string;
}

/** Key of the part holding everything no other part claims. */
export const SCAFFOLD_KEY = 'scaffold';

const REGISTRY_LIMIT = 16;
const registry = new Map<string, readonly PromptSection[]>();

/** Ordered collector the context builders write into while assembling. */
export class PromptSections {
  private readonly items: PromptSection[] = [];

  /**
   * Record a part and hand its text back unchanged, so a builder can write
   * `ctx += sections.add(...)`. Register in the order the text appears.
   *
   * @param key - Stable name of the part / 部分の名前
   * @param text - Text appended to the prompt; empty text is not recorded / 本文に足す文字列
   * @param opts - Resume policy and substitute text / 再開時の扱いと代替文
   * @returns `text` as given / 受け取った文字列
   */
  add(
    key: string,
    text: string,
    opts: { policy?: SectionPolicy; substitute?: string } = {},
  ): string {
    if (text) {
      this.items.push({
        key,
        text,
        policy: opts.policy ?? 'on_change',
        substitute: opts.substitute,
      });
    }
    return text;
  }

  /** The recorded parts in registration order. */
  list(): readonly PromptSection[] {
    return this.items;
  }
}

/**
 * Split an assembled prompt into the registered parts plus the scaffold.
 *
 * @param full - The assembled prompt / 組み立て済みの本文
 * @param sections - Parts in order of appearance / 出現順の部分
 * @returns Parts and scaffold, or null when a part is missing or a key repeats / 切り分けられなければ null
 */
export function splitIntoSections(
  full: string,
  sections: readonly PromptSection[],
): PromptSection[] | null {
  const keys = new Set<string>([SCAFFOLD_KEY]);
  let cursor = 0;
  let scaffold = '';
  for (const section of sections) {
    if (keys.has(section.key)) return null;
    keys.add(section.key);
    const at = full.indexOf(section.text, cursor);
    if (at < 0) return null;
    scaffold += full.slice(cursor, at);
    cursor = at + section.text.length;
  }
  scaffold += full.slice(cursor);
  return [...sections, { key: SCAFFOLD_KEY, text: scaffold, policy: 'on_change' }];
}

/**
 * Remember the parts of an assembled context. Keyed by the whole context string,
 * so a lookup can never return the parts of another assembly.
 *
 * @param context - Final context string / 最終的な context
 * @param sections - Its parts / その部分
 */
export function registerContextSections(context: string, sections: readonly PromptSection[]): void {
  registry.delete(context);
  registry.set(context, [...sections]);
  while (registry.size > REGISTRY_LIMIT) {
    registry.delete(registry.keys().next().value as string);
  }
}

/**
 * Parts registered for exactly this context. The entry stays, because a provider
 * fallback re-runs the same context.
 *
 * @param context - Context string / context 文字列
 * @returns The parts, or null when unknown / 無ければ null
 */
export function lookupContextSections(context: string): readonly PromptSection[] | null {
  return registry.get(context) ?? null;
}
