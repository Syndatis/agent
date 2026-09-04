import React, { useCallback, useEffect, useId, useRef, useState } from 'react';

import styles from './Select.module.css';

export interface MultiSelectOption {
  value: string;
  label: string;
}

export interface MultiSelectProps {
  values: string[];
  options: MultiSelectOption[];
  onChange: (values: string[]) => void;
  placeholder?: string;
  /** Override the trigger label when one or more values are selected. Receives the selected option list. */
  formatTrigger?: (selected: MultiSelectOption[]) => string;
  disabled?: boolean;
  id?: string;
  emptyLabel?: string;
}

/**
 * Multi-value sibling of `Select` — same dark-themed dropdown surface
 * with checkbox rows. Trigger label summarises the selection so the
 * component fits in tight form layouts.
 */
const MultiSelect: React.FC<MultiSelectProps> = ({
  values,
  options,
  onChange,
  placeholder = '— select —',
  formatTrigger,
  disabled,
  id,
  emptyLabel = 'No options',
}) => {
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const reactId = useId();
  const triggerId = id ?? `multiselect-${reactId}`;
  const listboxId = `${triggerId}-listbox`;

  const selected = options.filter((o) => values.includes(o.value));

  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    const onDocMouseDown = (e: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        close();
      }
    };
    document.addEventListener('mousedown', onDocMouseDown);
    return () => document.removeEventListener('mousedown', onDocMouseDown);
  }, [open, close]);

  const toggle = (value: string) => {
    if (values.includes(value)) {
      onChange(values.filter((v) => v !== value));
    } else {
      onChange([...values, value]);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;
    if (!open && (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown')) {
      e.preventDefault();
      setOpen(true);
      return;
    }
    if (open && e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  };

  const triggerLabel = selected.length === 0
    ? placeholder
    : formatTrigger
      ? formatTrigger(selected)
      : selected.length === 1
        ? selected[0].label
        : `${selected.length} selected`;

  return (
    <div className={styles.wrapper} ref={wrapperRef}>
      <button
        type="button"
        id={triggerId}
        ref={triggerRef}
        className={`${styles.trigger} ${open ? styles.triggerOpen : ''}`}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        onClick={() => !disabled && setOpen((v) => !v)}
        onKeyDown={onKeyDown}
      >
        <span
          className={`${styles.triggerLabel} ${selected.length === 0 ? styles.triggerLabelPlaceholder : ''}`}
        >
          {triggerLabel}
        </span>
        <span className={`${styles.caret} ${open ? styles.caretOpen : ''}`}>▼</span>
      </button>
      {open && (
        <ul className={styles.menu} role="listbox" id={listboxId} aria-multiselectable>
          {options.length === 0 ? (
            <li className={styles.optionEmpty}>{emptyLabel}</li>
          ) : (
            options.map((opt) => {
              const isSelected = values.includes(opt.value);
              return (
                <li
                  key={opt.value}
                  role="option"
                  aria-selected={isSelected}
                  className={`${styles.option} ${isSelected ? styles.optionSelected : ''}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    toggle(opt.value);
                  }}
                >
                  <span style={{ marginRight: 8 }}>{isSelected ? '☑' : '☐'}</span>
                  {opt.label}
                </li>
              );
            })
          )}
        </ul>
      )}
    </div>
  );
};

export default MultiSelect;
