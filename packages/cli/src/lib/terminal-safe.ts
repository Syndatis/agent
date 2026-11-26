/**
 * Text from a model, a tool or a fetched page, made safe to write to a
 * terminal: C0 control characters other than newline and tab, DEL, and the
 * C1 range are removed. An escape sequence in such text could otherwise set
 * the clipboard (OSC 52), retitle the window or redraw the prompt. Styling
 * the CLI adds itself (chalk) goes on after this, so it is kept.
 */
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function terminalSafe(text: string): string {
  return text.replace(UNSAFE, '');
}

const UNSAFE_OR_STYLE = /\u001b\[[0-9;]*m|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * `terminalSafe` for text the CLI has already styled: SGR sequences
 * (`ESC [ … m`, colour and weight) are kept, every other control removed.
 * For views that mix the CLI's styling with what agents wrote (titles,
 * TODO notes, status reports).
 */
export function terminalSafeStyled(text: string): string {
  return text.replace(UNSAFE_OR_STYLE, (match) => (match.length > 1 ? match : ''));
}
