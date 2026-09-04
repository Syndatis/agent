import {
    DOMParser,
    XMLSerializer,
    type Document as XMLDocument,
    type Element as XMLElement,
    type Node as XMLNode,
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

    async extractToolCalls(message: string, tools: Tool[]): Promise<[string, ToolCall[]]> {
        try {
            const dom = await this.parseXML(message);
            const root = dom.documentElement;
            if (!root) {
                throw new Error("XML parser returned a document without a root element");
            }
            const toolCalls: ToolCall[] = [];
            const toolNames = tools.map(t => t.name);
            
            // Find all direct child elements that match tool names
            const toolElements = Array.from(root.childNodes)
                .filter((node): node is XMLElement =>
                    node.nodeType === 1 && toolNames.includes((node as XMLElement).tagName)
                );
            
            // Create a new document using the existing JSDOM instance
            const newDoc = dom.implementation.createDocument(null, 'root');
            const newRoot = newDoc.documentElement;
            if (!newRoot) {
                throw new Error("XML parser could not create a result root element");
            }
            
            // Clone all nodes except tool elements
            for (const node of Array.from(root.childNodes)) {
                if (node.nodeType === 3) {
                    // Append text nodes directly
                    newRoot.appendChild(newDoc.createTextNode(node.textContent || ''));
                } else if (node.nodeType === 1) {
                    const el = node as XMLElement;
                    if (!toolElements.includes(el)) {
                        // Clone non-tool elements
                        newRoot.appendChild(newDoc.importNode(el, true));
                    }
                }
            }
            
            // Process each tool element
            for (const el of toolElements) {
                const tool = tools.find(t => t.name === el.tagName);
                if (!tool) continue;
                
                const params: Record<string, unknown> = {};
                
                // Process attributes
                for (const attr of Array.from(el.attributes)) {
                    params[attr.name] = attr.value;
                }
                
                // Process long-form parameters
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
                
                // Convert parameter types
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
                
                toolCalls.push({ name: tool.name, arguments: params });
            }
            
            // Serialize the cleaned document without root tags.
            const serializer = new XMLSerializer();
            let newMessage = '';
            
            // Serialize each child node of newRoot
            for (const child of Array.from(newRoot.childNodes)) {
                if (child.nodeType === 3) {
                    newMessage += child.textContent || '';
                } else if (child.nodeType === 1) {
                    newMessage += serializer.serializeToString(child as XMLNode);
                }
            }
            
            // If all content was tool calls, return empty string
            const trimmedMessage = newMessage.trim();
            // Check if the message contains only the tool calls we extracted
            if (toolElements.length > 0 && trimmedMessage === '') {
                return ['', toolCalls];
            }
            
            return [trimmedMessage, toolCalls];
        } catch (error: unknown) {
            console.error('XML parsing error:', error);
            return [message, []];
        }
    }
}
