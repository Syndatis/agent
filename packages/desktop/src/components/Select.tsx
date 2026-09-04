import React, { useCallback, useEffect, useId, useRef, useState } from 'react';

import styles from './Select.module.css';

export interface SelectOption {
  value: string;
  label: string;
}

export interface SelectProps {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  /** Optional id for the trigger element, useful for label htmlFor. */
  id?: string;
  /** When no options are available, this string is shown in the menu. */
  emptyLabel?: string;
}

/**
 * Lightweight CSS-styled combobox. Replaces the native <select> in
 * places where the browser-rendered <option> popup ignores our dark
 * theme. Keyboard support: Enter / Space opens, ↑/↓ moves the
 * highlight, Enter selects, Esc closes.
 *
 * Not a drop-in for every native-select feature — no multi-select, no
 * <optgroup>, no form submission integration. Sufficient for our
 * single-value pickers (Connection, Persona, ...).
 */
const Select: React.FC<SelectProps> = ({
  value,
  options,
  onChange,
  placeholder = '— select —',
  disabled,
  id,
  emptyLabel = 'No options',
}) => {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number>(-1);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const reactId = useId();
  const triggerId = id ?? `select-${reactId}`;
  const listboxId = `${triggerId}-listbox`;

  const selected = options.find((o) => o.value === value);

  const close = useCallback(() => {
    setOpen(false);
    setActiveIndex(-1);
  }, []);

  // Click outside dismisses the menu.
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

  // When opening, highlight the currently-selected option (or first).
  useEffect(() => {
    if (!open) return;
    const idx = options.findIndex((o) => o.value === value);
    setActiveIndex(idx >= 0 ? idx : 0);
  }, [open, options, value]);

  const choose = (val: string) => {
    onChange(val);
    close();
    triggerRef.current?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;
    if (!open) {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((i) => (options.length === 0 ? -1 : (i + 1) % options.length));
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((i) => (options.length === 0 ? -1 : (i - 1 + options.length) % options.length));
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const opt = options[activeIndex];
      if (opt) choose(opt.value);
    }
  };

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
          className={`${styles.triggerLabel} ${!selected ? styles.triggerLabelPlaceholder : ''}`}
        >
          {selected ? selected.label : placeholder}
        </span>
        <span className={`${styles.caret} ${open ? styles.caretOpen : ''}`}>▼</span>
      </button>
      {open && (
        <ul
          className={styles.menu}
          role="listbox"
          id={listboxId}
          aria-activedescendant={
            activeIndex >= 0 ? `${listboxId}-opt-${activeIndex}` : undefined
          }
        >
          {options.length === 0 ? (
            <li className={styles.optionEmpty}>{emptyLabel}</li>
          ) : (
            options.map((opt, i) => {
              const isSelected = opt.value === value;
              const isActive = i === activeIndex;
              const cls = [
                styles.option,
                isSelected ? styles.optionSelected : '',
                isActive && !isSelected ? styles.optionActive : '',
              ]
                .filter(Boolean)
                .join(' ');
              return (
                <li
                  key={opt.value}
                  id={`${listboxId}-opt-${i}`}
                  role="option"
                  aria-selected={isSelected}
                  className={cls}
                  onMouseDown={(e) => {
                    // mousedown (not click) so it fires before the
                    // wrapper's outside-click handler closes us.
                    e.preventDefault();
                    choose(opt.value);
                  }}
                  onMouseEnter={() => setActiveIndex(i)}
                >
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

export default Select;
