/** One control on a configuration form, as the form renderer draws it. */
export interface Field {
  key: string;
  label: string;
  type:
    | 'text'
    | 'password'
    | 'number'
    | 'textarea'
    | 'select'
    | 'checkboxes'
    | 'lines'
    | 'model'
    | 'workflows'
    /** Read-only informational row (no control, never saved). */
    | 'info';
  hint?: string;
  placeholder?: string;
  /** Values a text field offers as you type (a datalist), each with the name it is shown under. */
  suggestions?: Array<{ value: string; label: string }>;
  options?: string[];
  /** Rendered read-only (identifiers are immutable once created). */
  lockedInEdit?: boolean;
  required?: boolean;
  rows?: number;
  /** Serialise a textarea back into the wire shape. */
  parse?: (raw: string) => unknown;
  /** Render the wire shape into textarea text. */
  format?: (v: unknown) => string;
  /** What is wrong with the text as typed, shown as the field's error until it is fixed; saving waits for it. */
  check?: (raw: string) => string | undefined;
}
