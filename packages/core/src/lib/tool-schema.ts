import type { Tool, ToolParameter } from '../classes/LLMExecutor.js';

/** A tool's parameters as the JSON-schema object every provider wraps in its own envelope. */
export interface ToolParametersSchema {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    required: string[];
}

/**
 * A tool's parameter list as one JSON-schema object. Each property keeps its
 * whole schema (`items`, `enum`, nested `properties`, `anyOf`, ...) minus our
 * own bookkeeping keys: `name`, `required` and the CLI-only `longForm`.
 */
export function toolParametersSchema(tool: Pick<Tool, 'parameters'>): ToolParametersSchema {
    const properties: Record<string, Record<string, unknown>> = {};
    for (const param of tool.parameters) {
        const { name, required: _required, longForm: _longForm, requiredProperties, ...schema } = param;
        properties[name] = Array.isArray(requiredProperties) ? { ...schema, required: requiredProperties } : schema;
    }
    return {
        type: 'object',
        properties,
        required: tool.parameters.filter((p) => p.required).map((p) => p.name),
    };
}

/**
 * The reverse: a JSON-schema object (an MCP tool's `inputSchema`) as our
 * parameter list, each property's schema kept whole so it goes back out
 * unchanged. A property with no `type` of its own (an `anyOf`, a `$ref`)
 * keeps none: inventing one would contradict the rest of its schema.
 */
export function parametersFromJsonSchema(schema: unknown): ToolParameter[] {
    const object = schema as { properties?: unknown; required?: unknown } | null | undefined;
    const properties = object?.properties;
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return [];
    const required = new Set(Array.isArray(object?.required) ? object.required.filter((r): r is string => typeof r === 'string') : []);
    const parameters: ToolParameter[] = [];
    for (const [name, raw] of Object.entries(properties as Record<string, unknown>)) {
        const prop = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
        const { required: nested, ...rest } = prop;
        parameters.push({
            ...rest,
            name,
            type: prop.type as string,
            required: required.has(name),
            ...(Array.isArray(nested) ? { requiredProperties: nested as string[] } : {}),
        });
    }
    return parameters;
}
