import React, { useEffect, useRef, useState } from 'react';

export interface JsonTextareaProps
  extends Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange' | 'defaultValue'> {
  /** The parsed value; undefined for an empty box. */
  value: unknown;
  /** Called with each draft that parses (undefined when the box is emptied). */
  onChange: (value: unknown) => void;
  /** Class for the line that names a parse error. */
  errorClassName?: string;
}

const formatJson = (value: unknown): string => (value === undefined ? '' : JSON.stringify(value, null, 2));

/**
 * A textarea for a JSON value. The draft is kept as typed, so a partial
 * value can be written one character at a time; it reaches the parent once
 * it parses, and a parse error is shown under the box until then.
 */
const JsonTextarea: React.FC<JsonTextareaProps> = ({ value, onChange, errorClassName, ...rest }) => {
  const [draft, setDraft] = useState(() => formatJson(value));
  const [error, setError] = useState<string | null>(null);
  const sent = useRef<string>(JSON.stringify(value));

  useEffect(() => {
    const incoming = JSON.stringify(value);
    if (incoming === sent.current) return;
    sent.current = incoming;
    setDraft(formatJson(value));
    setError(null);
  }, [value]);

  const handle = (text: string) => {
    setDraft(text);
    if (!text.trim()) {
      setError(null);
      sent.current = JSON.stringify(undefined);
      onChange(undefined);
      return;
    }
    try {
      const parsed: unknown = JSON.parse(text);
      setError(null);
      sent.current = JSON.stringify(parsed);
      onChange(parsed);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Not valid JSON');
    }
  };

  return (
    <>
      <textarea {...rest} value={draft} onChange={(e) => handle(e.target.value)} aria-invalid={error ? true : undefined} />
      {error && <div className={errorClassName} role="alert">Not valid JSON yet: {error}</div>}
    </>
  );
};

export default JsonTextarea;
