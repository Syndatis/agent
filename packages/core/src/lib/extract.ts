import type { ToolCall } from '../classes/LLMExecutor.js'

export function extractFromTag(tag: string, content: string): string {
    const match = content.match(new RegExp(`<${tag}>(.*?)</${tag}>`, 's'));
    return match ? match[1].trim() : '';
}

export function extractFromTags(openingTag: string, closingTag: string, content: string): string {
    const match = content.match(new RegExp(`${openingTag}(.*?)${closingTag}`, 's'));
    return match ? match[1].trim() : '';
}

export function getToolUse(response: string): ToolCall | null {
    if (response.includes("<tool_call>")) {
        const toolUse = extractFromTag("tool_call", response);
        return JSON.parse(toolUse);
    } else if (response.includes("[TOOL_REQUEST]")) {
        const toolUse = extractFromTags("\[TOOL_REQUEST\]", "\[END_TOOL_REQUEST\]", response);
        return JSON.parse(toolUse);
    } else {
        return null;
    }
}
