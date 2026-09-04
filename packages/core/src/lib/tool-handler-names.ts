export const AVAILABLE_TOOL_HANDLERS = ['XMLToolHandler'] as const;

export function getAvailableToolHandlers(): string[] {
  return [...AVAILABLE_TOOL_HANDLERS];
}
