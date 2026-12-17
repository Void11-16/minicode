import type { Tool, ToolDefinition, ToolParameters } from "./tool.ts";

/**
 * 消融/灰度用的工具定义压缩：只缩短面向模型说明文字，保留完整 JSON Schema 结构。
 * Registry 仍用原始 parameters 做 Ajv 校验，因此不会改变参数契约。
 */

const SCHEMA_DESCRIPTION_MAX = 96;
const TOOL_DESCRIPTION_MAX = 180;

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const slice = text.slice(0, max);
  const sentence = Math.max(slice.lastIndexOf("。"), slice.lastIndexOf("；"), slice.lastIndexOf(";"), slice.lastIndexOf("."));
  if (sentence >= max * 0.45) return slice.slice(0, sentence + 1);
  return `${slice.slice(0, max - 1)}…`;
}

function compactSchema(value: unknown, depth = 0): unknown {
  if (Array.isArray(value)) return value.map((item) => compactSchema(item, depth));
  if (value === null || typeof value !== "object") return value;
  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(source)) {
    if (key === "description" && typeof item === "string") {
      result[key] = clip(item, depth === 0 ? SCHEMA_DESCRIPTION_MAX + 24 : SCHEMA_DESCRIPTION_MAX);
    } else if (key === "properties" && item && typeof item === "object" && !Array.isArray(item)) {
      result[key] = Object.fromEntries(Object.entries(item).map(([name, schema]) => [name, compactSchema(schema, depth + 1)]));
    } else if (["items", "anyOf", "oneOf", "allOf"].includes(key)) {
      result[key] = compactSchema(item, depth + 1);
    } else if (key === "additionalProperties" && item && typeof item === "object") {
      result[key] = compactSchema(item, depth + 1);
    } else {
      result[key] = item;
    }
  }
  return result;
}

export function compactToolParameters(parameters: ToolParameters): ToolParameters {
  return compactSchema(parameters) as ToolParameters;
}

export function compactToolDefinition(tool: Tool): ToolDefinition {
  return {
    name: tool.name,
    description: clip(tool.description, TOOL_DESCRIPTION_MAX),
    parameters: compactToolParameters(tool.parameters),
  };
}
