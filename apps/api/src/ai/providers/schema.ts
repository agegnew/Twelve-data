import type { ToolSpec } from './types.ts';

/**
 * JSON Schema for a tool's arguments.
 * - `strict` (OpenAI strict function tools): every property required, optional ones made nullable.
 * - `plain` (Anthropic input_schema, Gemini parametersJsonSchema): optional properties are simply not required, which
 *   avoids type arrays that not every provider's schema subset accepts.
 */
export function toolParameters(spec: ToolSpec, mode: 'strict' | 'plain'): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [name, field] of Object.entries(spec.fields)) {
    if (mode === 'strict') {
      properties[name] = field.optional ? nullable(field.schema) : field.schema;
      required.push(name);
    } else {
      properties[name] = field.schema;
      if (!field.optional) required.push(name);
    }
  }
  // OpenAI strict mode needs `required` even when empty; the other schema subsets are happier without an empty one.
  return mode === 'plain' && required.length === 0
    ? { type: 'object', properties, additionalProperties: false }
    : { type: 'object', properties, required, additionalProperties: false };
}

function nullable(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...schema };
  if (typeof schema.type === 'string') out.type = [schema.type, 'null'];
  if (Array.isArray(schema.enum)) out.enum = [...(schema.enum as unknown[]), null];
  return out;
}
