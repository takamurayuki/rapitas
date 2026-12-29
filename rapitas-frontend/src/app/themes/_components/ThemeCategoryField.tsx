/**
 * ThemeCategoryField
 *
 * Category selector of the theme form: shows the active category tab's
 * category, or a select when no tab is active. ThemeForm decides whether to
 * show it at all.
 */
import { useTranslations } from 'next-intl';
import type { Category } from '@/types';
import type { FormData } from '../_hooks/useThemesPage';

type Props = {
  formData: FormData;
  setFormData: (data: FormData) => void;
  categories: Category[];
  selectedCategoryId: number | null;
  renderIcon: (iconName: string | null | undefined, size?: number) => React.ReactNode;
};

/**
 * The "belongs to category" section.
 *
 * @param props.selectedCategoryId - Active tab; when set, the category is shown read-only. / 選択中タブ
 */
export function ThemeCategoryField({
  formData,
  setFormData,
  categories,
  selectedCategoryId,
  renderIcon,
}: Props) {
  const t = useTranslations('themes');
  return (
    <div className="border-t border-zinc-200 dark:border-zinc-700 pt-4 space-y-3">
      <label className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
        {t('belongsToCategory')} <span className="text-red-500">*</span>
      </label>
      {selectedCategoryId !== null ? (
        <div className="flex items-center gap-2">
          {(() => {
            const cat = categories.find((c) => c.id === formData.categoryId);
            if (!cat) return null;
            return (
              <span
                className="inline-flex items-center gap-2 text-sm font-medium px-3 py-2 rounded-lg"
                style={{
                  backgroundColor: cat.color + '15',
                  color: cat.color,
                  border: `1px solid ${cat.color}40`,
                }}
              >
                {renderIcon(cat.icon, 16)}
                {cat.name}
              </span>
            );
          })()}
        </div>
      ) : (
        <select
          value={formData.categoryId ?? ''}
          onChange={(e) =>
            setFormData({
              ...formData,
              categoryId: e.target.value ? Number(e.target.value) : null,
            })
          }
          aria-label={t('belongsToCategory')}
          className="w-full rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 px-3 py-2 text-sm focus:outline-none focus:border-indigo-400 transition-all"
        >
          <option value="" disabled>
            {t('selectCategory')}
          </option>
          {categories.map((cat) => (
            <option key={cat.id} value={cat.id}>
              {cat.name}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}
