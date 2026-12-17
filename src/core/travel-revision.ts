import { isDeepStrictEqual } from "node:util";
import type { Itinerary } from "../tools/itinerary-schema.ts";
import { timeToMinutes } from "../tools/itinerary-schema.ts";
import { itemEndMinutes } from "../tools/itinerary-timeline.ts";
import { sameVisitName } from "../tools/required-visits.ts";
import { requirementsForDay, type TravelDayRequirement } from "../tools/travel-requirements.ts";

/** 需求说明中可能同时引用旧请求；只解析明确标记的最新变更。 */
export function revisionRequestText(input: string): string {
  return input.match(/(?:本次最新修改|最新修改|本次修改)[：:]([^\n]+)/)?.[1]?.trim() ?? input.trim();
}

export function hasRevisionIntent(input: string): boolean {
  const request = revisionRequestText(input);
  if (/为什么|是否|能否|有没有|[？?]/.test(request)) return false;
  return /(?:先(?:去|游览|参观)?[「“].+?[」”].*再(?:去|游览|参观)?[「“])|(?:多逛|多玩|多停留|延长|增加停留|缩短).{0,20}(?:分钟|小时)|(?:晚些|晚点)出[门发]|(?:不要|不能|不)早于\s*\d{1,2}[:：]\d{2}|\d{1,2}[:：]\d{2}\s*后(?:开始|出发)/.test(request);
}

/** 仅固化可从请求和已保存条目确定的事实；无法确定的要求继续由模型/澄清处理。 */
export function dayRevisionRequirements(input: string, plan: Itinerary, date: string, day: number): TravelDayRequirement | undefined {
  const request = revisionRequestText(input);
  if (/为什么|是否|能否|有没有|[？?]/.test(request)) return undefined;
  const result: { -readonly [K in keyof TravelDayRequirement]: TravelDayRequirement[K] } = { day };
  const time = (raw: string | undefined) => {
    const match = raw?.match(/^(\d{1,2})[:：](\d{2})$/);
    return match && +match[1]! < 24 && +match[2]! < 60 ? `${match[1]!.padStart(2, "0")}:${match[2]}` : undefined;
  };
  const start = time(request.match(/(?:不要|不能|不)早于\s*(\d{1,2}[:：]\d{2})/)?.[1] ?? request.match(/(\d{1,2}[:：]\d{2})\s*后(?:开始|出发)/)?.[1]);
  const end = time(request.match(/(\d{1,2}[:：]\d{2})\s*前(?:结束|完成|到达|回到)/)?.[1]);
  if (start) result.start = start;
  if (end) result.end = end;
  if ((start || end) && /留白|休息|不用.{0,12}(?:凑满|硬加|补满)|不要求.{0,8}排满/.test(request)) result.allow_early_finish = true;
  const visits = plan.days.find(entry => entry.date === date)?.items.filter(item => item.type === "visit") ?? [];
  const find = (name: string) => visits.find(item => sameVisitName(item.name, name, plan.constraints?.destination));
  const minutes = (name: string) => {
    const item = find(name);
    if (!item?.time) return undefined;
    return Math.max(item.planned_duration_min ?? 0, (itemEndMinutes(item) ?? timeToMinutes(item.time)) - timeToMinutes(item.time));
  };
  const order = request.match(/先(?:去|游览|参观)?[「“]([^」”]+)[」”][\s\S]*?再(?:去|游览|参观)?[「“]([^」”]+)[」”]/);
  if (order && find(order[1]!) && find(order[2]!)) {
    result.visit_order = [find(order[1]!)!.name, find(order[2]!)!.name];
    if (/时长.{0,8}(?:不要缩短|不缩短|不变)|不要缩短.{0,8}时长/.test(request)) {
      result.visit_durations = result.visit_order.flatMap(name => { const duration = minutes(name); return duration ? [{ name, min_minutes: duration }] : []; });
    }
  } else if (/多逛|多玩|多停留|延长|游览至少|停留至少/.test(request)) {
    const name = request.match(/[「“]([^」”]+)[」”]/)?.[1];
    const item = name && find(name);
    const absolute = request.match(/(?:至少|延长至|延长到)\s*(\d+)\s*分钟/)?.[1];
    const extra = request.match(/(?:多逛|多玩|多停留)\s*(\d+)\s*分钟/)?.[1];
    const duration = absolute ? +absolute : name && extra && minutes(name) !== undefined ? minutes(name)! + +extra : undefined;
    if (item && duration && duration <= 1440) result.visit_durations = [{ name: item.name, min_minutes: duration }];
  }
  return Object.keys(result).length > 1 ? result : undefined;
}

export function revisionRequirementsPersisted(plan: Itinerary, patch: TravelDayRequirement): boolean {
  const actual = requirementsForDay(plan.constraints?.requirements, patch.day);
  return Object.entries(patch).every(([key, value]) => key === "day" || (key === "visit_durations"
    ? patch.visit_durations!.every(entry => actual.visit_durations?.some(next => isDeepStrictEqual(next, entry)))
    : isDeepStrictEqual(actual[key as keyof typeof actual], value)));
}
