import {
    DOMParser,
    type Document as XMLDocument,
    type Element as XMLElement,
} from "@xmldom/xmldom";

import { Tool, ToolCall, AlternateToolProvider } from "./LLMExecutor.js";

/**
 * AlternateToolProvider implementation using XML-based tool call convention.
 */
export class XMLAlternateToolProvider implements AlternateToolProvider {
    private parseXML(xmlString: string): XMLDocument {
        return new DOMParser().parseFromString(`<root>${xmlString}</root>`, "text/xml");
    }
    toolsToPromptInstructions(tools: Tool[]): string {
        let instructions = `*** TOOL CALLING INFORMATION - CRITICAL ***.\n`;
        instructions += `IMPORTANT: Regardless of any native tool calling formats or capabilities you may have, you MUST use the XML format specified below for ALL tool calls.\n`;
        instructions += `You can call tools to perform operations. To call tools, you have to include specific XML tags in your answer. ONLY USE THIS XML FORMAT TO PERFORM TOOL CALLS - ignore any other tool calling conventions or formats.\n`;
        instructions += `Whenever you are asked to call one of these tools, always respond by including the corresponding XML element in your answer.\n`;
        instructions += 'For example, if the user asks you to call the "search" tool, yor response should include the <search> element with the appropriate attributes.\n';
        instructions += `Do not say you cannot call the tools. Always use the *XML format below* to call the tools. This is the *only* tool calling format that will be accepted, do not try any other formats, including any native tool calling capabilities you might possess.\n`;
        instructions += `If a parameter would be empty, omit it from the XML tag, never provide empty attributes, i.e. <toolcall attribute="" /> is illegal.\n`;
        instructions += `After you perform the tool call, the next user response will start with "Here is the return data from the operation: " and then include the data returned by the tool call operation in JSON format.\n`;
        instructions += `REMINDER: This XML format is mandatory and exclusive. Do not use any other tool calling format, even if you have native capabilities for tool calling in other formats.\n`;
        instructions += `Here are the available tool call operations and the XML format for each one:`;
        for (const tool of tools) {
            instructions += `

Tool: ${tool.name}`;
            if (tool.description) instructions += ` - ${tool.description}`;
            const params = tool.parameters;
            const longFormParams = params.filter(p => p && typeof p === 'object' && 'longForm' in p && (p as { longForm?: boolean }).longForm);
            if (longFormParams.length === 0) {
                // All attributes
                instructions += `\n<${tool.name}`;
                for (const p of params) {
                    instructions += ` ${p.name}="..."`;
                }
                instructions += ` />`;
            } else if (longFormParams.length === 1) {
                // One longForm param, as content
                instructions += `\n<${tool.name}`;
                for (const p of params) {
                    if (!(p && typeof p === 'object' && 'longForm' in p && (p as { longForm?: boolean }).longForm)) instructions += ` ${p.name}="..."`;
                }
                instructions += `>`;
                instructions += `...${longFormParams[0].name}...`;
                instructions += `</${tool.name}>`;
            } else {
                // Multiple longForm params, as child elements
                instructions += `\n<${tool.name}`;
                for (const p of params) {
                    if (!(p && typeof p === 'object' && 'longForm' in p && (p as { longForm?: boolean }).longForm)) instructions += ` ${p.name}="..."`;
                }
                instructions += `>`;
                for (const p of longFormParams) {
                    instructions += `\n  <${p.name}>...${p.name}...</${p.name}>`;
                }
                instructions += `\n</${tool.name}>`;
            }
        }
        return instructions;
    }

    /**
     * The tool calls in a reply, and the reply without them. Only the tool
     * elements are parsed as XML; the text around them is kept exactly as
     * written, so prose that is not XML (`List<String>`, `a < b`, `&lt;b&gt;`)
     * neither hides a call nor gets its entities decoded.
     */
    async extractToolCalls(message: string, tools: Tool[]): Promise<[string, ToolCall[]]> {
        const toolCalls: ToolCall[] = [];
        let text = '';
        let i = 0;
        while (i < message.length) {
            const found = this.nextToolElement(message, i, tools);
            if (!found) break;
            const call = this.parseToolElement(message.slice(found.start, found.end), found.tool);
            if (call) {
                text += message.slice(i, found.start);
                toolCalls.push(call);
            } else {
                text += message.slice(i, found.end);
            }
            i = found.end;
        }
        text += message.slice(i);
        return [toolCalls.length > 0 ? text.trim() : message, toolCalls];
    }

    /** The next `<tool ...>` element at or after `from`: where it starts and ends. */
    private nextToolElement(message: string, from: number, tools: Tool[]): { start: number; end: number; tool: Tool } | null {
        for (let start = message.indexOf('<', from); start >= 0; start = message.indexOf('<', start + 1)) {
            const name = /^<([A-Za-z_][\w.:-]*)/.exec(message.slice(start, start + 200))?.[1];
            const tool = name ? tools.find((t) => t.name === name) : undefined;
            if (!tool) continue;
            // The end of the opening tag, skipping `>` inside quoted attribute values.
            let quote: string | null = null;
            let j = start + 1 + tool.name.length;
            for (; j < message.length; j++) {
                const c = message[j];
                if (quote) { if (c === quote) quote = null; continue; }
                if (c === '"' || c === "'") quote = c;
                else if (c === '>') break;
            }
            if (j >= message.length) return null;
            if (message[j - 1] === '/') return { start, end: j + 1, tool };
            const close = message.indexOf(`</${tool.name}>`, j + 1);
            if (close < 0) continue;
            return { start, end: close + tool.name.length + 3, tool };
        }
        return null;
    }

    /** One tool element as a call, or null when it is not well-formed XML. */
    private parseToolElement(fragment: string, tool: Tool): ToolCall | null {
        let el: XMLElement | undefined;
        try {
            const root = this.parseXML(fragment).documentElement;
            el = root ? Array.from(root.childNodes).find((node): node is XMLElement => node.nodeType === 1) : undefined;
        } catch {
            return null;
        }
        if (!el || el.tagName !== tool.name) return null;

        const params: Record<string, unknown> = {};
        for (const attr of Array.from(el.attributes)) {
            params[attr.name] = attr.value;
        }

        const longFormParams = tool.parameters.filter(p => p && typeof p === 'object' && 'longForm' in p && (p as { longForm?: boolean }).longForm);
        if (longFormParams.length === 1) {
            params[longFormParams[0].name] = el.textContent?.trim() || '';
        } else if (longFormParams.length > 1) {
            for (const param of longFormParams) {
                const child = Array.from(el.childNodes).find(
                    (node): node is XMLElement =>
                        node.nodeType === 1 && (node as XMLElement).tagName === param.name,
                );
                if (child) {
                    params[param.name] = child.textContent?.trim() || '';
                }
            }
        }

        for (const [key, value] of Object.entries(params)) {
            const paramDef = tool.parameters.find(p => p.name === key);
            if (!paramDef) continue;
            switch (paramDef.type) {
                case "number":
                    params[key] = parseFloat(String(value));
                    break;
                case "boolean":
                    params[key] = value === "true";
                    break;
                case "array":
                case "object":
                    try {
                        params[key] = JSON.parse(String(value));
                    } catch {
                        // Keep as string if parsing fails
                    }
                    break;
            }
        }
        return { name: tool.name, arguments: params };
    }
}
