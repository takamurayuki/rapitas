'use client';
// custom-option-input

import { useState } from 'react';
import { isImeComposing } from '@/utils/ime';
import { Button } from '@/components/ui/button/Button';
import { Input } from '@/components/ui/input';

interface CustomOptionInputProps {
  /** Placeholder shown in the text field / 入力欄のプレースホルダ */
  placeholder: string;
  /** Label for the add button / 追加ボタンのラベル */
  addLabel: string;
  /** Called with the entered text when the user adds it / 追加時に入力テキストを渡す */
  onAdd: (label: string) => void;
}

/**
 * Free-text input row for adding a custom option to a multi-select phase.
 * Adds on Enter or button click, then clears. Keeps its own draft state so the
 * parent only hears about committed entries.
 *
 * @param props - CustomOptionInputProps / CustomOptionInputProps参照
 */
export function CustomOptionInput({ placeholder, addLabel, onAdd }: CustomOptionInputProps) {
  const [value, setValue] = useState('');

  const commit = () => {
    const trimmed = value.trim();
    if (!trimmed) return;
    onAdd(trimmed);
    setValue('');
  };

  return (
    <div className="flex gap-2">
      <Input
        type="text"
        value={value}
        placeholder={placeholder}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !isImeComposing(e)) {
            e.preventDefault();
            commit();
          }
        }}
        className="flex-1"
      />
      <Button
        variant="outline"
        onClickAction={commit}
        disabled={!value.trim()}
        className="shrink-0"
      >
        + {addLabel}
      </Button>
    </div>
  );
}
