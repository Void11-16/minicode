import type { Tool } from "./tool.ts";

/**
 * 消融用：把 save_itinerary 拆成 outline / day / edit / repair 四个小工具。
 * 每个包装器只暴露该阶段需要的字段，真正的校验、合并、提交和导出仍由原工具完成。
 */
export function createSplitItineraryTools(save: Tool): Tool[] {
  const base = {
    effect: "managed_write" as const,
    outputKind: "itinerary" as const,
    category: "itinerary" as const,
    ...(save.operationRoot === undefined ? {} : { operationRoot: save.operationRoot }),
  };
  return [
    {
      ...base,
      name: "save_itinerary_outline",
      description: "保存或更新行程粗排 outline；覆盖日期、必去预留和跨日去重，不代表完成。",
      keywords: ["粗排", "outline", "预留", "行程骨架"],
      parameters: {
        type: "object",
        required: ["title"],
        additionalProperties: false,
        properties: {
          title: { type: "string", description: "与需求单一致" },
          outline: {
            type: "array",
            description: "每日粗排；日期必须覆盖需求单",
            items: {
              type: "object",
              required: ["date", "visits"],
              properties: {
                date: { type: "string", description: "YYYY-MM-DD" },
                theme: { type: "string" },
                visits: {
                  type: "array",
                  items: {
                    type: "object",
                    required: ["name"],
                    properties: {
                      name: { type: "string" },
                      evidence_id: { type: "string" },
                      repeat_reason: { type: "string" },
                    },
                  },
                },
              },
            },
          },
          expected_revision: { type: "integer" },
        },
      },
      execute: (args, ctx) => save.execute(args, ctx),
    },
    {
      ...base,
      name: "save_itinerary_day",
      description: "逐日保存实际时间线 schedule；程序计算时间、交通、午餐和等待。",
      keywords: ["逐日保存", "schedule", "时间线", "交通"],
      parameters: {
        type: "object",
        required: ["title", "schedule"],
        additionalProperties: false,
        properties: {
          title: { type: "string", description: "与需求单一致" },
          schedule: {
            type: "object",
            description: "单日时间线",
            required: ["date"],
            properties: {
              date: { type: "string", description: "YYYY-MM-DD" },
              visits: {
                type: "array",
                items: {
                  type: "object",
                  required: ["name"],
                  properties: {
                    name: { type: "string" },
                    duration_min: { type: "integer", minimum: 1, maximum: 720 },
                    at: { type: "string" },
                  },
                },
              },
              mode: { type: "string", enum: ["walking", "transit", "driving"] },
              leg_modes: { type: "array", items: { type: "string", enum: ["walking", "transit", "driving"] } },
              start_place: { type: "string" },
              end_place: { type: "string" },
              available_start: { type: "string" },
              available_end: { type: "string" },
              return_station: { type: "string" },
            },
          },
          expected_revision: { type: "integer" },
        },
      },
      execute: (args, ctx) => save.execute(args, ctx),
    },
    {
      ...base,
      name: "edit_itinerary",
      description: "按日期和稳定 ID 局部修改已保存行程；replace/remove/move。",
      keywords: ["局部修改", "替换", "删除", "移动", "edits"],
      parameters: {
        type: "object",
        required: ["title", "edits"],
        additionalProperties: false,
        properties: {
          title: { type: "string", description: "与需求单一致" },
          edits: {
            type: "array",
            items: {
              type: "object",
              required: ["op", "date", "item_id"],
              properties: {
                op: { type: "string", enum: ["remove", "replace", "move"] },
                date: { type: "string" },
                item_id: { type: "string" },
                to_date: { type: "string" },
                item: {
                  type: "object",
                  properties: {
                    name: { type: "string" },
                    evidence_id: { type: "string" },
                    time: { type: "string" },
                    end_time: { type: "string" },
                    planned_duration_min: { type: "number" },
                    note: { type: "string" },
                  },
                },
              },
            },
          },
          expected_revision: { type: "integer" },
        },
      },
      execute: (args, ctx) => save.execute(args, ctx),
    },
    {
      ...base,
      name: "repair_itinerary",
      description: "复用已查路线，对指定日期做本地路线补段和顺延修复。",
      keywords: ["路线修复", "repair_routes", "顺延", "缺段"],
      parameters: {
        type: "object",
        required: ["title", "repair_routes"],
        additionalProperties: false,
        properties: {
          title: { type: "string", description: "与需求单一致" },
          repair_routes: {
            type: "array",
            items: { type: "string" },
            description: "需要修复的日期 YYYY-MM-DD",
          },
          expected_revision: { type: "integer" },
        },
      },
      execute: (args, ctx) => save.execute(args, ctx),
    },
  ];
}
