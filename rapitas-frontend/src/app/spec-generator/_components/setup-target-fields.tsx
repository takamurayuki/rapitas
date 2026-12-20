'use client';

/**
 * setup-target-fields
 *
 * The two choices made just before scaffolding: which Category the theme is
 * filed under, and which parent folder the project directory is created in.
 * Both were previously unreachable from the UI — the category was hardcoded to
 * 開発 and the output folder always fell back to ~/Projects, even though the
 * backend already accepted a basePath.
 *
 * NOT responsible for performing the setup — result-phase owns that action.
 */
import { useEffect, useState } from 'react';
import { API_BASE_URL } from '@/utils/api';
import { Input } from '@/components/ui/input';
import { MUTED, chipClass } from './wizard-ui';

interface Category {
  id: number;
  name: string;
  mode: string;
}

interface SetupTargetFieldsProps {
  /** Chosen category id; null lets the backend pick a development-mode fallback. / 未選択はnull */
  categoryId: number | null;
  onSetCategoryId: (id: number | null) => void;
  /** Parent directory for the project folder; empty means ~/Projects. / 空で ~/Projects */
  basePath: string;
  onSetBasePath: (value: string) => void;
}

const LABEL_CLASS = `mb-2 text-xs font-semibold ${MUTED}`;

const HINT_CLASS = `mt-1.5 text-[11px] ${MUTED}`;

/**
 * Renders the category picker and output-folder input.
 *
 * @param props - SetupTargetFieldsProps / SetupTargetFieldsProps参照
 */
export function SetupTargetFields({
  categoryId,
  onSetCategoryId,
  basePath,
  onSetBasePath,
}: SetupTargetFieldsProps) {
  const [categories, setCategories] = useState<Category[]>([]);

  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE_URL}/categories`)
      .then((r) => (r.ok ? r.json() : []))
      .then((data) => {
        if (cancelled) return;
        setCategories(Array.isArray(data) ? data : (data?.data ?? []));
      })
      // Fail soft: an empty list hides the picker and the backend applies its
      // 開発 fallback, which is exactly the previous behaviour.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <>
      {categories.length > 0 && (
        <div className="mb-4">
          <div className={LABEL_CLASS}>カテゴリ</div>
          <div className="flex flex-wrap gap-2">
            {categories.map((c) => {
              const selected = c.id === categoryId;
              return (
                <button
                  key={c.id}
                  onClick={() => onSetCategoryId(selected ? null : c.id)}
                  className={`px-3.5 py-2 text-[13px] ${chipClass(selected)}`}
                >
                  {c.name}
                </button>
              );
            })}
          </div>
          <div className={HINT_CLASS}>
            未選択なら「開発」になります。開発以外を選ぶと自動実行の対象外になります。
          </div>
        </div>
      )}

      <div className="mb-4">
        <label htmlFor="scaffold-base-path" className={`block ${LABEL_CLASS}`}>
          出力先フォルダ
        </label>
        <Input
          id="scaffold-base-path"
          type="text"
          value={basePath}
          onChange={(e) => onSetBasePath(e.target.value)}
          placeholder="空欄なら ~/Projects"
          // NOTE: duplicates the visible <label> text — jsx-a11y's
          // control-has-associated-label does not accept htmlFor alone here.
          aria-label="出力先フォルダ"
          spellCheck={false}
          className="font-mono"
        />
        <div className={HINT_CLASS}>このフォルダ直下にプロジェクト用のフォルダを作成します。</div>
      </div>
    </>
  );
}
