'use client';
// proposed-options

import type { DynamicItem } from '../_types/types';
import { WizardIcon } from './wizard-icons';
import { MUTED, OptionCard } from './wizard-ui';

interface ProposedOptionsProps {
  /** Options proposed from the user's concept. / 題材から提案された選択肢 */
  items: readonly DynamicItem[];
  /** Heading above the block. / ブロックの見出し */
  heading: string;
  /** Picks one. / 選択 */
  onPick: (id: string) => void;
  /** Ids currently selected, for multi-select screens. / 選択済みID */
  selected?: readonly string[];
  /** True while candidates are still being fetched. / 取得中 */
  loading?: boolean;
  /** Why there are none, when the fetch degraded. / 取得できなかった理由 */
  degradedReason?: string;
}

/**
 * The AI-proposed options, shown above the static catalog.
 *
 * NOTE: deliberately the SAME card markup as the static grids. The user's
 * complaint was that the fixed catalogs constrain what can be built, not that
 * the interaction was wrong — so only the heading distinguishes the two
 * sources, and a pick behaves identically either way.
 *
 * Renders nothing when there is nothing to say: no items, not loading and no
 * reason means the user never entered a concept, and an empty labelled block
 * would be pure noise on the screen they already had.
 */
export function ProposedOptions({
  items,
  heading,
  onPick,
  selected,
  loading,
  degradedReason,
}: ProposedOptionsProps) {
  if (items.length === 0 && !loading && !degradedReason) return null;

  return (
    <div className="mb-6">
      <div className="mb-2.5 flex items-center gap-[7px] text-[13px] font-semibold">
        <span className="flex text-indigo-600 dark:text-indigo-400">
          <WizardIcon name="Sparkles" size={16} />
        </span>
        {heading}
      </div>

      {loading && <div className={`text-xs ${MUTED}`}>お題に合わせた選択肢を考えています…</div>}

      {items.length > 0 && (
        <div className="grid grid-cols-3 gap-2.5">
          {items.map((item) => (
            <OptionCard
              key={item.id}
              selected={selected?.includes(item.id) ?? false}
              onClick={() => onPick(item.id)}
              className="gap-2.5!"
            >
              <span className="flex shrink-0 text-indigo-600 dark:text-indigo-400">
                <WizardIcon name={item.icon} size={20} />
              </span>
              <span className="text-sm font-semibold">{item.label}</span>
            </OptionCard>
          ))}
        </div>
      )}

      {!loading && items.length === 0 && degradedReason && (
        <div className={`text-xs leading-relaxed ${MUTED}`}>
          {degradedReason}
          定番の選択肢から選べます。
        </div>
      )}
    </div>
  );
}
