import React, { useEffect, useRef, useState } from 'react';

type FieldProps = Omit<
  React.InputHTMLAttributes<HTMLInputElement> & React.TextareaHTMLAttributes<HTMLTextAreaElement>,
  'value' | 'onChange' | 'defaultValue'
>;

export interface DelimitedInputProps<T> extends FieldProps {
  /** The parsed value the parent holds. */
  value: T;
  onChange: (value: T) => void;
  parse: (text: string) => T;
  format: (value: T) => string;
  /** A textarea rather than a one-line input. */
  multiline?: boolean;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * A text box for a value typed as text (a comma list, KEY=VALUE lines). It
 * keeps what the user typed and hands the parsed value up on every change;
 * it rewrites its text only when the value changes from outside. Rebuilding
 * the text from the parsed value on each keystroke dropped a trailing comma
 * or space as it was typed, so a second item could not be entered.
 */
export function DelimitedInput<T>({ value, onChange, parse, format, multiline = false, ...rest }: DelimitedInputProps<T>) {
  const [text, setText] = useState(() => format(value));
  const sent = useRef<T>(value);

  useEffect(() => {
    if (same(value, sent.current)) return;
    sent.current = value;
    setText(format(value));
    // `format` is a formatting rule, not state: a new function each render must not re-sync.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const handle = (next: string) => {
    setText(next);
    const parsed = parse(next);
    sent.current = parsed;
    onChange(parsed);
  };

  return multiline ? (
    <textarea {...rest} value={text} onChange={(e) => handle(e.target.value)} />
  ) : (
    <input type="text" {...rest} value={text} onChange={(e) => handle(e.target.value)} />
  );
}

/** "a, b ,c" → ['a', 'b', 'c']; empty items are dropped. */
export function parseCommaList(text: string): string[] {
  return text.split(',').map((item) => item.trim()).filter(Boolean);
}

export function formatCommaList(items: readonly string[] | undefined): string {
  return (items ?? []).join(', ');
}

export default DelimitedInput;
