import { externalNow } from "../core/external-environment.ts";
import { createHash } from "node:crypto";
import { extractClosure, type ClosureSource } from "./closure-policy.ts";
import type { ItineraryOpeningHours } from "./itinerary-schema.ts";
import { declaredOpeningAlias, mentionsOpeningPlace, openingVenueLabel, sameOpeningPlace, scopeOpeningCampus } from "./opening-place.ts";
import { WEEKDAYS, clock as time, calendarDate as date, recurringScope, splitRecurringSections, scopeKey, hasScope, scopeApplies, validScope, otherOpeningSubject, type TimeRule, type AdmissionRule, type OpeningScope } from "./opening-schedule.ts";
export type { TimeRule } from "./opening-schedule.ts";
export { mentionsOpeningPlace } from "./opening-place.ts";

export const OPENING_POLICY_VERSION = 14;
export const OPENING_FIELDS = ["hours", "closure", "last_admission", "sessions", "notices"] as const;
export type OpeningField = typeof OPENING_FIELDS[number];
export type OpeningStatus = "verified" | "not_found" | "conflicting" | "needs_confirmation";
export type SourceKind = "official" | "government" | "platform" | "amap" | "osm" | "search";
const SOURCE_PRIORITY: Record<SourceKind, number> = { official: 4, government: 3, platform: 2, amap: 1, osm: 1, search: 0 };
export interface OpeningSource extends ClosureSource {
  readonly kind?: SourceKind;
  readonly content_kind?: "snippet" | "page";
  readonly closure_scope?: Pick<OpeningScope, "start_date" | "end_date">;
  readonly published_at?: number;
}
export interface OpeningSession { readonly starts: string; readonly ends?: string }
export interface OpeningValues {
  hours: readonly TimeRule[];
  closure: { readonly closed_on: readonly string[]; readonly holiday_exception: boolean } & Pick<OpeningScope, "start_date" | "end_date">;
  last_admission: string | readonly AdmissionRule[];
  sessions: readonly OpeningSession[];
  notices: { readonly closed_dates: readonly string[]; readonly closed_ranges: readonly { start: string; end?: string }[] };
}
export interface OpeningCitation { readonly title: string; readonly url?: string; readonly quote: string; readonly kind: SourceKind; readonly observed_at: number; readonly content_kind?: "snippet" | "page"; readonly published_at?: number; readonly subject_quote?: string }
export type OpeningFact = { [K in OpeningField]: {
  readonly id: string; readonly policy_version: number; readonly city: string; readonly name: string; readonly place_id?: string;
  readonly field: K; readonly status: OpeningStatus; readonly value?: OpeningValues[K]; readonly sources: readonly OpeningCitation[]; readonly observed_at: number;
  /** 来源声明的开放规则与明确只描述局部时段的规则分开；未知时间不推断关闭。 */
  readonly coverage?: "source_declared" | "partial" | "unknown";
  readonly alternatives?: readonly { readonly value: OpeningValues[K]; readonly sources: readonly OpeningCitation[] }[];
} }[OpeningField];
export { WEEKDAYS } from "./opening-schedule.ts";

function factCoverage(field: OpeningField, citations: readonly OpeningCitation[], status: OpeningStatus): NonNullable<OpeningFact["coverage"]> {
  if (status !== "verified") return "unknown";
  if (citations.every((source) => source.kind === "amap" || source.kind === "osm")) return "source_declared";
  if (field !== "hours") return "partial";
  const quote = citations.map((source) => source.quote).join("\n");
  // “开放时间：上午9–12点”仍是明确的开放规则；仅凭“上午”不能降级为未知。
  if (/(?:部分|局部)(?:开放)?时段|已知(?:的)?(?:部分)?(?:开放)?时段/.test(quote)) return "partial";
  return "source_declared";
}

export function requestedOpeningFields(args: Record<string, unknown>): OpeningField[] {
  if (Array.isArray(args.fields)) {
    if (!args.fields.length || args.fields.some((f) => !OPENING_FIELDS.includes(f as OpeningField))) throw new Error("fields必须为hours/closure/last_admission/sessions/notices的非空数组");
    return [...new Set(args.fields as OpeningField[])].sort();
  }
  const name = String(args.place ?? "");
  return ["hours", ...(/博物|纪念馆|美术馆/.test(name) ? ["closure" as const] : []), ...(/喷泉|演出|剧场|灯光秀/.test(name) ? ["sessions" as const] : [])].sort() as OpeningField[];
}

function normalized(text: string): string { return text.replace(/：/g, ":").replace(/(\d{1,2})\s*:\s*([0-5]\d)/g, "$1:$2").replace(/([\u4e00-\u9fff]{2,3})省(?=博物(?:馆|院))/g, "$1"); }
const KNOWN_OFFICIAL_HOSTS = new Set([
  "dpm.org.cn", "www.dpm.org.cn", "chnmuseum.cn", "www.chnmuseum.cn",
  "hhhtbwg.cn", "www.hhhtbwg.cn", "81-china.com", "www.81-china.com",
  "cntwg.com", "www.cntwg.com", "szmuseum.com", "www.szmuseum.com",
  "cdmuseum.com", "www.cdmuseum.com", "panda.org.cn", "www.panda.org.cn",
]);

function hostOf(source: OpeningSource): string | undefined {
  try { return new URL(source.url ?? "").hostname.toLowerCase(); } catch { return undefined; }
}

/** 官方场馆域名不一定是 .gov.cn；标题和常见馆方域名都要参与分级。 */
export function sourceKind(source: OpeningSource): SourceKind {
  if (isUntrustedDocument(source)) return "search";
  if (source.kind) return source.kind;
  const host = hostOf(source);
  if (host === undefined) return "search";
  if (host.endsWith(".gov.cn")) return "government";
  if (KNOWN_OFFICIAL_HOSTS.has(host)) return "official";
  if (host.endsWith(".ctrip.com") && /\/sight\//.test(new URL(source.url!).pathname)) return "platform";
  if (/(?:museum|bwg|bowuguan|dpm|chnmuseum|81-china|cntwg)/i.test(host) && !/(?:zhidao|baike|wenku|baijiahao)/.test(host)) return "official";
  return "search";
}
export function sourcePriority(fact: OpeningFact): number {
  return Math.max(-1, ...fact.sources.map((s) => SOURCE_PRIORITY[s.kind]));
}

const WEAK_SOURCE_HOST = /(?:^|\.)(?:zhidao\.baidu\.com|baijiahao\.baidu\.com|sohu\.com|qq\.com|163\.com|douyin\.com|meipian\.cn|jianshu\.com|xiaohongshu\.com|bendibao\.com|bjnews\.com\.cn)$/i;
function isUntrustedDocument(source: Pick<OpeningSource, "url">): boolean {
  const host = hostOf({ ...source, title: "", snippet: "" });
  return host !== undefined && /(?:^|\.)(?:wenku\.baidu\.com|zhidao\.baidu\.com|baike\.baidu\.com|baike\.so\.com)$/i.test(host);
}

/** 只按域名和显式分级判断；新闻/问答/聚合页不能在没有正文时冒充可靠事实。 */
export function isWeakOpeningSource(source: OpeningSource): boolean {
  if (isUntrustedDocument(source)) return true;
  if (source.kind === "official" || source.kind === "government") return false;
  const host = hostOf(source);
  return host !== undefined && WEAK_SOURCE_HOST.test(host);
}

function sourcePublishedAt(source: OpeningSource): number | undefined {
  if (source.published_at !== undefined && Number.isFinite(source.published_at)) return source.published_at;
  // 只认标题、摘要开头或明确发布/更新标记附近的日期；票价政策里的“自某年起”不是发布时间。
  const titleDate = source.title.match(/^\s*((?:20\d{2})[-年/]\d{1,2}[-月/]\d{1,2})/)?.[1];
  const snippetLead = source.snippet.match(/^\s*((?:20\d{2})[-年/]\d{1,2}[-月/]\d{1,2})/)?.[1];
  const marked = [...source.snippet.matchAll(/(?:发布|更新|发表于|日期|时间)[:：\s]*((?:20\d{2})[-年/]\d{1,2}[-月/]\d{1,2})/g)].map((match) => match[1]!);
  const values = [titleDate, snippetLead, ...marked].flatMap((value) => {
    if (value === undefined) return [];
    const parts = value.split(/[-年/月]/).filter(Boolean);
    const time = Date.parse(`${parts[0]}-${parts[1]!.padStart(2, "0")}-${parts[2]!.padStart(2, "0")}T00:00:00+08:00`);
    return Number.isFinite(time) ? [time] : [];
  });
  return values.length ? Math.max(...values) : undefined;
}
const chinaDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" });

export function isHistoricalOpening(fact: OpeningFact | undefined, now = externalNow().getTime()): boolean {
  return fact?.field === "hours" && fact.status === "verified" && Boolean(fact.value?.length
    && fact.value.every((rule) => rule.end_date !== undefined && rule.end_date < chinaDate.format(now)));
}

function clockMinutes(value: string): number {
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}

function closingMinute(rule: TimeRule): number {
  return clockMinutes(rule.closes) + (rule.closes < rule.opens ? 1440 : 0);
}

const OPEN_LABEL = "(?:开放入[馆园场]|开馆|开园|开始参观)";
const CLOSE_LABEL = "(?<!开)(?:闭馆|闭园|停止开放|结束营业)";
const ADMISSION_LABEL = "(?:最后|最晚|停止|截止)(?:入场|入馆|入园|检票)";
const CLOCK_LABEL = `(?:${OPEN_LABEL}|${CLOSE_LABEL}|${ADMISSION_LABEL})(?:时间)?`;
const CLOCK_VALUE = "(?<!\\d)\\d{1,2}:[0-5]\\d(?!\\d)";
const CLOCK_PAIRS = new RegExp(`(${CLOCK_LABEL})\\s*:?\\s*(${CLOCK_VALUE})|(${CLOCK_VALUE})\\s*(${CLOCK_LABEL})`, "g");
const OPEN_CLOCK_LABEL = new RegExp(`^${OPEN_LABEL}`);
const ADMISSION_CLOCK_LABEL = new RegExp(`^${ADMISSION_LABEL}`);
const VISIT_HOURS_LABEL = /(?:对外开放|开放|营业|参观|游览|开馆|开园)(?:时间|时段)/;
const VISIT_HOURS_HEADING = /(?:开放时间|参观时间|营业时间|开闭馆时间)\s*:?\s*$/;
const SCHEDULE_HEADING = /(?:时间|时段|安排|说明|须知|指南)\s*:?\s*$/;
const OTHER_TIME_LABEL = /(?:系统|预约|订票|售票|票务|放票|客服|咨询|热线|停车|接驳|通行|登记|讲解|服务内容)[\p{Script=Han}]{0,8}(?:时间|时段|时刻|开放|营业)/u;
const TIME_RANGE = /(\d{1,2}:[0-5]\d)\s*[-—~至到]\s*(\d{1,2}:[0-5]\d)/g;
const TIME_CLAUSE_BOUNDARY = new RegExp(`[，,（(](?=(?=[^，,（）()]*?(?:\\d{1,2}:|全天|24\\s*小时))[^\\d，,（）()]{0,28}?(?:${OTHER_TIME_LABEL.source}|${VISIT_HOURS_LABEL.source}))`, "u");
const ALL_DAY_HOURS = /24\s*小时(?:营业|开放)|全天(?:对外)?(?:开放|营业)|(?:开放|营业)时间\s*:?\s*全天(?:24\s*小时)?/;
const VENUE_SUBJECT = /^(?:本馆|本院|我馆|我院|全馆|全院|全园|本园|本景区|场馆|馆区|景点|场地)$/;

function splitOperationalClauses(text: string): string[] {
  // 有些网页把参观时段和系统时段写进同一行；先拆出有自己标签的分句。
  return text.split(/[。！？；;\n｡]/).flatMap((line) => line.split(TIME_CLAUSE_BOUNDARY));
}

function scheduleLabel(text: string): string {
  return text.replace(/周末(?:及|和|、)(?:国家)?(?:法定)?节假日/g, "周末")
    .replace(/\d{4}[-年]\d{1,2}[-月]\d{1,2}日?|\d{1,2}月\d{1,2}日?|\b\d{1,2}\.\d{1,2}\b/g, "")
    .replace(/^((?:周|星期)[一二三四五六日天](?:[、，,](?:周|星期)[一二三四五六日天])*)\s*[（(][^)）]+[)）]\s*$/, "$1")
    .replace(/(?:每|逢)?(?:周|星期)[一二三四五六日天](?:\s*(?:至|到|[-–—])\s*(?:周|星期)?[一二三四五六日天])?/g, "")
    .replace(/(?:全年|每日|每天|每年|每周|每逢|工作日|周末|旺季|淡季|夏季|冬季|暑期|次年|来年|上午|下午|从|自|起|至|到)|[\s、，,:（）()—–~－-]/g, "");
}

/** 区间须绑定场馆开放标签、场馆主语或明确的开放表头。 */
function visitRanges(sentence: string, timetable: boolean, isVenue: (text: string) => boolean) {
  const matches = [...sentence.matchAll(TIME_RANGE)];
  let visit = false;
  return matches.map((match, index) => {
    const previous = matches[index - 1];
    const start = previous ? previous.index + previous[0].length : 0;
    const end = match.index + match[0].length;
    const before = sentence.slice(start, match.index);
    const after = sentence.slice(end, matches[index + 1]?.index);
    const postfix = /^\s*(?:对外)?(?:开放|营业)(?=$|[，,。；;（）()\s])/.exec(after)?.[0];
    const label = VISIT_HOURS_LABEL.exec(before);
    const head = scheduleLabel(before);
    const isOther = OTHER_TIME_LABEL.test(before) || /(?:为|是)(?:观展|参观|游览|客流)高峰/.test(after);
    const serviceVenue = /^(.+?)\s*服务时间\s*:?\s*$/.exec(before)?.[1]?.trim();
    const subject = label && scheduleLabel(before.slice(0, label.index));
    const qualifier = label && scheduleLabel(before.slice(label.index + label[0].length));
    const explicitlyLabeled = label && (!subject || isVenue(subject)) && /^(?:为|调整为)?$/.test(qualifier ?? "");
    // 以紧邻该区间的标签为准。纯时刻表行可继承明确的开放表头。
    visit = !isOther && (Boolean(explicitlyLabeled)
      || Boolean(serviceVenue && isVenue(serviceVenue))
      || /^(?:为)?(?:开放|开馆|开园|营业)$/.test(head)
      || (!head && Boolean(postfix))
      || Boolean(head && isVenue(head))
      || (!head && (timetable || Boolean(previous && visit))));
    const opens = time(match[1]!), closes = time(match[2]!);
    const quote = sentence.slice(start, matches[index + 1] ? end + (postfix?.length ?? 0) : sentence.length).trim();
    return { visit, isOther, quote, rule: opens && closes && opens !== "24:00" && opens !== closes ? { opens, closes } : undefined };
  });
}

/** 同一个时刻只配一个标签。票务页常用“09:00 开馆时间 16:30 停止入馆”。 */
function labeledClocks(sentence: string): { namedOpen?: string; namedClose?: string; admission?: string } {
  const clocks: { namedOpen?: string; namedClose?: string; admission?: string } = {};
  for (const match of sentence.matchAll(CLOCK_PAIRS)) {
    const label = (match[1] ?? match[4])!, value = (match[2] ?? match[3])!;
    if (OPEN_CLOCK_LABEL.test(label)) clocks.namedOpen ??= value;
    else if (ADMISSION_CLOCK_LABEL.test(label)) clocks.admission ??= value;
    else clocks.namedClose ??= value;
  }
  return clocks;
}

function weekdaysBeforeTime(sentence: string): string[] | undefined {
  const prefix = sentence.split(/\d{1,2}:[0-5]\d/, 1)[0]!;
  const days = new Set<string>();
  for (const match of prefix.matchAll(/(?:周|星期)([一二三四五六日天])(?:\s*(?:至|到|[-–—])\s*(?:周|星期)?([一二三四五六日天]))?/g)) {
    const first = "日一二三四五六".indexOf(match[1]!.replace("天", "日"));
    const last = match[2] ? "日一二三四五六".indexOf(match[2].replace("天", "日")) : first;
    for (let i = first; ; i = (i + 1) % 7) { days.add(WEEKDAYS[i]!); if (i === last) break; }
  }
  if (days.size) return [...days];
  if (/周末/.test(prefix)) return ["Saturday", "Sunday"];
  if (/工作日/.test(prefix)) return ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
  return undefined;
}

function adjacentMonthDay(value: string, days: number): string {
  return new Date(Date.parse(`2000-${value}T00:00:00Z`) + days * 86_400_000).toISOString().slice(5, 10);
}

/** 官网票务表中的入园窗口与闭园时刻分开，月份列表保留实际适用范围。 */
function expandMonthlyAdmission(text: string): string {
  return text.replace(/(\d{1,2}月(?:(?:、|至)\d{1,2}月)+)\s*入园时间\s*:\s*(\d{1,2}:[0-5]\d)\s*[-—至]\s*(\d{1,2}:[0-5]\d)\s*[;；]\s*闭园时间\s*:\s*(\d{1,2}:[0-5]\d)/g,
    (original, months: string, opens: string, admission: string, closes: string) => {
      const values = [...months.matchAll(/(\d{1,2})月/g)].map((match) => Number(match[1]));
      if (values.some((month) => month < 1 || month > 12) || (months.includes("至") && values.length !== 2)) return original;
      const spans: Array<[number, number]> = [];
      if (months.includes("至")) spans.push([values[0]!, values[1]!]);
      else for (const month of values) {
        const previous = spans.at(-1);
        if (previous && month === previous[1] + 1) previous[1] = month;
        else spans.push([month, month]);
      }
      return spans.map(([start, end]) => {
        const last = new Date(Date.UTC(2000, end, 0)).getUTCDate();
        return `${start}月1日至${end}月${last}日 开放时间${opens}-${closes}，最后入园${admission}`;
      }).join("。");
    });
}

/** 只提取当前实体的句子；招聘、其他场馆及不明确季节条件不降格成通用事实。 */
export function extractOpeningFacts(city: string, name: string, sources: readonly OpeningSource[], requested: readonly OpeningField[], placeId?: string, now = externalNow().getTime()): OpeningFact[] {
  const candidates = new Map<OpeningField, { value: OpeningValues[OpeningField]; citation: OpeningCitation }[]>();
  const uncertain = new Map<OpeningField, OpeningCitation[]>();
  const add = <K extends OpeningField>(field: K, value: OpeningValues[K], citation: OpeningCitation) => candidates.set(field, [...candidates.get(field) ?? [], { value, citation }]);
  for (const source of sources.slice(0, 8)) {
    const subject = normalized(name), title = normalized(source.title);
    const scoped = scopeOpeningCampus(title, normalized(source.snippet).slice(0, 4000), name, city);
    if (!scoped || /招聘|雇用|招标|培训资料|文库/.test(title)) continue;
    const body = scoped.text
      .replace(/(\d{1,2}:[0-5]\d)\s*[-‐‑‒–—―－~～]+\s*(?=\d{1,2}:[0-5]\d)/g, "$1-");
    const alias = declaredOpeningAlias(`${title}\n${body}`, subject, city);
    const aliases = [alias, scoped.campus].filter((value): value is string => value !== undefined);
    const mentions = (text: string) => mentionsOpeningPlace(text, subject, city) || Boolean(alias && mentionsOpeningPlace(text, alias, city));
    if (!scoped.campus && !mentions(`${title}\n${body}`)) continue;
    const kind = sourceKind(source), traceable = kind === "amap" || Boolean(source.url && /^https?:\/\//.test(source.url));
    const limitedNotice = /\d{4}\s*年.{0,12}(?:局部开放|部分开放)|近期.{0,8}(?:展馆|展厅).{0,8}(?:对外)?开放/.test(title);
    const ambiguous = new Set<OpeningField>();
    const undatedSpecial = new Set<OpeningField>();
    // 预约分时说明可能内嵌季节日期，必须在拆分季节前判断其用途。
    const operationalText = splitOperationalClauses(expandMonthlyAdmission(body)).map((clause) => {
      const ancillary = OTHER_TIME_LABEL.test(clause) && !VISIT_HOURS_LABEL.test(clause);
      if (/选择入馆时段|(?:售票|预约)(?:放票)?(?:时间|(?:入[馆园场])?时段)|停车场|停车费|(?:为|是)(?:观展|参观|游览|客流)高峰期/.test(clause)
        || ancillary) return ancillary && !/\d{1,2}:[0-5]\d/.test(clause) ? clause : "";
      return splitRecurringSections(clause);
    }).join("\n");
    // 先核对场馆，再拆字段分句，避免逗号后的“停止入馆”丢失主语。
    const sentences = operationalText.replace(/[，,](?=\s*(?:但|其中)?[^，,。；;\n]{2,28}(?:博物馆|博物院|纪念馆|街区)(?:开放时间|的开放时间|有参观时间|\s*\d{1,2}:))/g, "\n").split(/[\n]|(?=(?:简介|服务内容|游玩时间|景点地址|出行攻略|门票(?:价格)?)\s*:)/).map((s) => s.trim()).filter((s) => {
      if (!s || /^(?:简介|服务内容|游玩时间|景点地址|出行攻略|门票(?:价格)?)\s*:/.test(s)) return false;
      if (/通行时间|交通路线|车程|地铁|公交|驾车|步行|热线/.test(s) && !OTHER_TIME_LABEL.test(s)) return false;
      const label = /^(.{2,40}?(?:博物馆|博物院|纪念馆|美术馆|公园|景区))\s*:/.exec(s)?.[1];
      const matches = mentions(s);
      if (!matches && !scoped.campus && !mentions(title)) return false;
      const venueText = s.replace(/^((?:周|星期)[一二三四五六日天](?:[、，,](?:周|星期)[一二三四五六日天])*)\s*[（(][^)）]+[)）](?=\s*\d{1,2}:)/, "$1");
      const otherVenue = /[\u4e00-\u9fff]{2,24}(?:博物馆|博物院|纪念馆|美术馆)/.test(venueText) && !matches;
      const abbreviatedHeading = /^(植物园|公园|景区)\s*开放时间\s*:?$/.exec(s)?.[1];
      const matchingHeading = abbreviatedHeading && subject.endsWith(abbreviatedHeading) && sameOpeningPlace(title, subject, city);
      return (!label || sameOpeningPlace(label, subject, city) || aliases.includes(label))
        && !otherVenue && (matchingHeading || !otherOpeningSubject(s, subject, city, aliases)) && !(/它们|这些场馆|类似|参考其他/.test(s) && !matches);
    }).flatMap((s) => /延时|试行|临时|[（(]除(?:国家)?(?:法定|国定)节?假日外[，,]\s*(?:周|星期)/.test(s)
      ? [s] : s.split(/[，,](?=\s*(?:周|星期|每周|开放|开馆|入馆|最后|最晚|《[^》]+》|\d{1,2}:[0-5]\d\s*(?:停止|截止)))/));
    const publishedAt = sourcePublishedAt(source);
    const subjectQuote = scoped.text.split(/\n|。/).find((line) => openingVenueLabel(line) && (mentions(line) || scoped.campus))
      ?? (mentions(source.title) ? source.title : undefined);
    const text = sentences.join("；"), citation: OpeningCitation = { title: source.title, url: source.url, quote: text, kind, observed_at: now, content_kind: source.content_kind,
      ...(subjectQuote ? { subject_quote: subjectQuote.slice(0, 500) } : {}), ...(publishedAt === undefined ? {} : { published_at: publishedAt }) };
    const hours: TimeRule[] = [], sessions: OpeningSession[] = [], admissions: AdmissionRule[] = [];
    const hoursQuotes = new Set<string>();
    const extensions: { scope: OpeningScope; closes: string }[] = [];
    const tables = new Map<string, { scope: OpeningScope; opens: Set<string>; closes: Set<string> }>();
    let activeScope: OpeningScope = {}, unclearScope = false;
    let scopeQuote: string | undefined;
    const closureScopes: Pick<OpeningScope, "start_date" | "end_date">[] = [];
    const structuredHours = kind === "amap" || kind === "osm";
    let heading = VISIT_HOURS_LABEL.test(title) && !OTHER_TIME_LABEL.test(title) ? source.title : undefined;
    let unclearHours = false;
    const citeHours = (quote: string) => {
      if (subjectQuote) hoursQuotes.add(subjectQuote);
      if (heading) hoursQuotes.add(heading);
      if (scopeQuote) hoursQuotes.add(scopeQuote);
      hoursQuotes.add(quote);
    };
    const isVenue = (value: string) => VENUE_SUBJECT.test(value) || sameOpeningPlace(value, subject, city) || aliases.some((alias) => sameOpeningPlace(value, alias, city));
    for (const sentence of sentences) {
      if (SCHEDULE_HEADING.test(sentence) && !/\d{1,2}:[0-5]\d/.test(sentence)) {
        if (VISIT_HOURS_HEADING.test(sentence) && !OTHER_TIME_LABEL.test(sentence)) heading = sentence;
        else if (!/^(?:开馆|开园|闭馆|闭园|停止|截止|最后|最晚)/.test(sentence)) {
          heading = undefined; activeScope = {}; unclearScope = false; scopeQuote = undefined;
          continue;
        }
      }
      const recurring = recurringScope(sentence);
      if (recurring) { activeScope = recurring; unclearScope = false; scopeQuote = sentence.split(/\d{1,2}:[0-5]\d/, 1)[0]?.trim(); }
      else if (/^(?:旺季|淡季|夏季|冬季|暑期)/.test(sentence)
        || (!/\d{4}[-年]/.test(sentence) && /\d{1,2}月\d{1,2}日?\s*(?:至|到|[-—~])/.test(sentence))) { activeScope = {}; unclearScope = true; scopeQuote = undefined; }
      const candidates = visitRanges(sentence, structuredHours || heading !== undefined, isVenue);
      const ranges = candidates.flatMap((part) => part.rule ? [part.rule] : []);
      const { namedOpen, namedClose, admission } = labeledClocks(sentence);
      const allDay = ALL_DAY_HOURS.exec(sentence);
      const allDaySubject = allDay && scheduleLabel(sentence.slice(0, allDay.index));
      const venueAllDay = allDay && (!allDaySubject || isVenue(allDaySubject));
      const hasHours = venueAllDay || namedOpen || namedClose || candidates.some((part) => part.visit);
      const event = /场次|第[一二三四五六七八九十\d]+场|开演|喷泉|水幕电影|灯光秀|(?:演出|表演)\s*(?:开放)?\s*时间|喷放时间|各一场/.test(sentence);
      if (!event && (allDay && !venueAllDay || candidates.some((part) => !part.isOther && (!part.visit || !part.rule)))) unclearHours = true;
      const conditional = /并非|不是|不再|曾经|此前|原定|原为|旧公告|淡季|旺季|冬季|夏季|暑期|节假日|\d{1,2}月\d{1,2}日/.test(sentence);
      if (event && (conditional || /\d{4}[-年]|(?:周|星期)[一二三四五六日天]/.test(sentence) || ranges.some((r) => r.closes === "24:00"))) ambiguous.add("sessions");
      else if (event) {
        if (ranges.length) sessions.push(...ranges.map((r) => ({ starts: r.opens, ends: r.closes })));
        else sessions.push(...[...sentence.matchAll(/\d{1,2}:[0-5]\d/g)].flatMap((m) => { const t = time(m[0]); return t && t !== "24:00" ? [{ starts: t }] : []; }));
      }
      const hasFullDate = /\d{4}(?:-\d{1,2}-\d{1,2}|年\d{1,2}月\d{1,2}日)/.test(sentence);
      const relativeSnippet = source.content_kind !== "page" && /(?:今日|明日|今天|明天|后天)\s*(?:已闭[馆园][;；，, ]*)?\s*\d{1,2}:/.test(sentence);
      const hoursText = sentence.replace(/[（(]除(?:国家)?(?:法定|国定)节?假日外[，,]\s*(?:周|星期)[一二三四五六日天](?:休馆|闭馆)[)）]/g, "")
        // “周末及法定节假日”明确给出了普通周末；仅提取可表达的周末部分。
        .replace(/(周末)(?:及|和|、)(?:国家)?(?:法定)?节假日/g, "$1");
      const specialHours = /特殊营业时间/.test(sentence) && !hasFullDate;
      const unsupported = limitedNotice || relativeSnippet || specialHours || /非全天|不全天|并非|不是|不再|曾经|此前|原定|原为|旧公告/.test(sentence)
        || (!hasFullDate && /节假日|临时|调整(?!为|至)/.test(hoursText))
        || (!hasFullDate && !activeScope.start_month_day && (/淡季|旺季|冬季|夏季|暑期|\d{1,2}月\d{1,2}日|\d{1,2}日期间/.test(sentence) || unclearScope));
      if (unsupported) {
        const pending = specialHours ? undatedSpecial : ambiguous;
        if (hasHours) pending.add("hours");
        if (admission) pending.add("last_admission");
        continue;
      }
      const dates = [...sentence.matchAll(/\d{4}(?:-\d{1,2}-\d{1,2}|年\d{1,2}月\d{1,2}日)/g)].flatMap((m) => { const d = date(m[0]); return d ? [d] : []; });
      const weekdays = weekdaysBeforeTime(sentence);
      if (dates.length > 2 || (dates.length === 2 && (!/至|到|—|~|\d\s*-\s*\d{4}/.test(sentence) || dates[0]! > dates[1]!))) { if (hasHours) ambiguous.add("hours"); continue; }
      const scope: OpeningScope = { ...(dates.length ? {} : activeScope), ...(weekdays ? { weekdays } : {}), ...(dates.length ? {
        ...(!/截至|截止/.test(sentence) ? { start_date: dates[0] } : {}),
        ...(!(dates.length === 1 && /起|开始|自|从/.test(sentence)) ? { end_date: dates.at(-1) } : {}),
      } : {}) };
      if (!validScope(scope)) { if (hasHours) ambiguous.add("hours"); if (admission) ambiguous.add("last_admission"); continue; }
      // 独立日期/星期表头约束后续行；闭馆公告中的日期和星期不能变成开放表头。
      const periodHeader = dates.length === 2 && /期间|将于|开放|时段/.test(sentence) && !/展览|展出|优惠|票价|暂停|停止|关闭/.test(sentence);
      if (periodHeader || !/\d{1,2}:[0-5]\d|闭馆|闭园|暂停|停止|公告|发布/.test(sentence) && (dates.length || weekdays)) {
        activeScope = scope; unclearScope = false; scopeQuote = sentence;
      }
      if (/(?:每周|逢周|星期|周)[一二三四五六日天]\s*(?:例行|全天|正常)?(?:休馆|闭馆|闭店|不开放)/.test(sentence)) {
        closureScopes.push({ ...(scope.start_date ? { start_date: scope.start_date } : {}), ...(scope.end_date ? { end_date: scope.end_date } : {}) });
      }
      if (hasFullDate && dates.length === 0) { activeScope = {}; unclearScope = true; if (hasHours) ambiguous.add("hours"); continue; }
      if (admission) { const t = time(admission); if (t && t !== "24:00") admissions.push({ time: t, ...scope }); else ambiguous.add("last_admission"); }
      const extendedUntil = /延长开放至\s*(\d{1,2}:[0-5]\d)/.exec(sentence)?.[1];
      const extendedClose = extendedUntil && time(extendedUntil);
      if (recurring && !weekdays && extendedClose) { extensions.push({ scope, closes: extendedClose }); citeHours(sentence); }
      if (!ranges.length && (namedOpen || namedClose)) {
        const key = scopeKey(scope), table = tables.get(key) ?? { scope, opens: new Set<string>(), closes: new Set<string>() };
        const opens = namedOpen && time(namedOpen), closes = namedClose && time(namedClose);
        if (opens && opens !== "24:00") table.opens.add(opens);
        if (closes) table.closes.add(closes);
        tables.set(key, table);
        citeHours(sentence);
      }
      if (!event && venueAllDay) {
        hours.push({ opens: "00:00", closes: "24:00", ...scope });
        citeHours(sentence);
      } else if (!event && !/(?:上午票|下午票|夜场票)\s*入园时间/.test(sentence)) {
        for (const part of candidates) {
          if (part.rule && part.visit) { hours.push({ ...part.rule, ...scope }); citeHours(part.quote); }
        }
      }
    }
    for (const table of tables.values()) {
      // 同一日期块中，明确“闭馆时间”优先于未标用途的区间终点。
      // 仅借用唯一的开始时刻，不把未标明用途的终点推断为最后入场。
      if (table.opens.size === 0 && table.closes.size === 1) {
        const matching = hours.filter((rule) => scopeKey(rule) === scopeKey(table.scope));
        const starts = new Set(matching.map((rule) => rule.opens));
        if (starts.size === 1) {
          const opens = [...starts][0]!, closes = [...table.closes][0]!;
          if (opens !== closes) {
            for (let i = hours.length - 1; i >= 0; i--) if (scopeKey(hours[i]!) === scopeKey(table.scope)) hours.splice(i, 1);
            hours.push({ opens, closes, ...table.scope });
          }
        }
      }
      if (table.opens.size === 1 && table.closes.size === 1) {
        const opens = [...table.opens][0]!, closes = [...table.closes][0]!;
        if (opens !== closes) hours.push({ opens, closes, ...table.scope }); else ambiguous.add("hours");
      } else if ((table.opens.size || table.closes.size) && !hours.some((r) => scopeKey(r) === scopeKey(table.scope)
        && (table.opens.size === 0 || (table.opens.size === 1 && table.opens.has(r.opens))) && (table.closes.size === 0 || (table.closes.size === 1 && table.closes.has(r.closes))))) ambiguous.add("hours");
    }
    // 有明确季节和唯一常规窗口的“延长开放”是替代规则。保留两个互斥的适用范围。
    const extension = extensions.length === 1 ? extensions[0] : undefined;
    const base = hours.length === 1 ? hours[0] : undefined;
    if (extension && base && !hasScope(base) && clockMinutes(extension.closes) > closingMinute(base)) {
      const start = extension.scope.start_month_day!, end = extension.scope.end_month_day!;
      const rest = { start_month_day: adjacentMonthDay(end, 1), end_month_day: adjacentMonthDay(start, -1) };
      if (rest.start_month_day !== start) {
        hours.splice(0, 1, { ...base, ...rest }, { ...base, ...extension.scope, closes: extension.closes });
        if (admissions.some((r) => scopeKey(r) === scopeKey(extension.scope))) {
          for (const [index, rule] of admissions.entries()) if (!hasScope(rule)) admissions[index] = { ...rule, ...rest };
        }
      }
    }
    const submit = <K extends OpeningField>(field: K, value: OpeningValues[K]) => {
      if (ambiguous.has(field)) return;
      if (traceable || kind === "osm") add(field, value, field === "hours" ? { ...citation, quote: [...hoursQuotes].join("；") } : citation);
      else ambiguous.add(field);
    };
    const distinctHours = [...new Map(hours.map((r) => [JSON.stringify(r), r])).values()];
    const minutes = (v: string) => Number(v.slice(0, 2)) * 60 + Number(v.slice(3));
    const overlaps = distinctHours.some((a, i) => distinctHours.slice(i + 1).some((b) => scopeKey({ ...a, weekdays: undefined }) === scopeKey({ ...b, weekdays: undefined })
      && (a.weekdays ?? WEEKDAYS).some((day) => (b.weekdays ?? WEEKDAYS).includes(day))
      && Math.max(minutes(a.opens), minutes(b.opens)) < Math.min(minutes(a.closes), minutes(b.closes))));
    if (overlaps || distinctHours.length > 30) ambiguous.add("hours"); else if (distinctHours.length && !ambiguous.has("hours")) submit("hours", distinctHours);
    if (!distinctHours.length && unclearHours) ambiguous.add("hours");
    if (sessions.length > 30) ambiguous.add("sessions"); else if (sessions.length) submit("sessions", [...new Map(sessions.map((r) => [JSON.stringify(r), r])).values()]);
    const distinctAdmissions = [...new Map(admissions.map((r) => [JSON.stringify(r), r])).values()];
    if (distinctAdmissions.length > 30 || distinctAdmissions.some((a, i) => distinctAdmissions.slice(i + 1).some((b) => scopeKey(a) === scopeKey(b) && a.time !== b.time))) ambiguous.add("last_admission");
    else if (distinctAdmissions.length) submit("last_admission", distinctAdmissions.length === 1 && !hasScope(distinctAdmissions[0]!) ? distinctAdmissions[0]!.time : distinctAdmissions);
    const closureText = sentences.filter((s) => !/调整为|恢复/.test(s) || /闭馆|休馆|无休/.test(s)).join("；");
    const closure = extractClosure(name, [{ ...source, title: name, snippet: closureText }], city, aliases);
    const closurePeriods = [...new Map(closureScopes.map((value) => [JSON.stringify(value), value])).values()];
    const closureScope = source.closure_scope ?? closurePeriods[0];
    if (closure.verified && !limitedNotice && closurePeriods.length <= 1 && validScope(closureScope ?? {})) submit("closure", { closed_on: closure.closed_on, holiday_exception: closure.holiday_exception, ...closureScope });
    else if (closure.mentioned) ambiguous.add("closure");
    const closedDates: string[] = [], closedRanges: { start: string; end?: string }[] = [];
    for (const sentence of sentences) {
      // “某日17:00闭馆”是当天关门时刻，不是全天闭馆公告。
      const notice = sentence.replace(/\d{1,2}:[0-5]\d\s*(?:闭馆|闭园|停止开放)/g, "")
        .replace(/(?:闭馆|闭园|停止开放)(?:时间)?\s*:?\s*\d{1,2}:[0-5]\d/g, "");
      if (!/闭馆|暂停开放|停止开放|闭园/.test(notice) || /不闭馆|正常开放|照常开放|取消闭馆/.test(notice)) continue;
      if (/若|如遇|遇到|遇恶劣|视天气|视情况/.test(notice)) continue;
      if (/曾经|此前|原定|原为|旧公告/.test(notice) || (/(?:每周|周|星期)[一二三四五六日天]/.test(notice) && !/临时|暂停/.test(notice))) continue;
      const dates = [...sentence.matchAll(/\d{4}(?:-\d{1,2}-\d{1,2}|年\d{1,2}月\d{1,2}日)/g)].flatMap((m) => { const d = date(m[0]); return d ? [d] : []; });
      if (dates.length === 1 && /(?:即日|日起|\d起)|(?:自|从).{0,20}(?:暂停|停止)开放/.test(sentence)) closedRanges.push({ start: dates[0]! });
      else if (dates.length === 1) closedDates.push(dates[0]!);
      else if (dates.length === 2 && /至|到|—|~/.test(sentence) && dates[0]! <= dates[1]!) closedRanges.push({ start: dates[0]!, end: dates[1]! });
      else if (dates.length) ambiguous.add("notices");
      else if (/\d{1,2}月\d{1,2}日|近日|即日起|临时/.test(sentence)) ambiguous.add("notices");
    }
    if (closedDates.length || closedRanges.length) submit("notices", { closed_dates: [...new Set(closedDates)], closed_ranges: closedRanges });
    for (const field of new Set([...ambiguous, ...undatedSpecial])) uncertain.set(field, [...uncertain.get(field) ?? [], citation]);
  }
  const fields = new Set<OpeningField>([...requested, ...candidates.keys(), ...uncertain.keys()]);
  const today = chinaDate.format(now);
  const facts = [...fields].map((field) => {
    const values = candidates.get(field) ?? [];
    const current = field === "hours" ? values.filter(({ value }) =>
      (value as OpeningValues["hours"]).some((rule) => !rule.end_date || rule.end_date >= today)) : values;
    const eligible = current.length ? current : values;
    const priority = (s: OpeningCitation) => SOURCE_PRIORITY[s.kind] * 2 + Number(s.content_kind === "page");
    const best = eligible.filter((v) => priority(v.citation) === Math.max(...eligible.map((r) => priority(r.citation))));
    if (field === "hours") {
      // 比较同级来源各自最后一段的闭园时刻，完整保留选中来源的时段和适用条件。
      const closes = (value: OpeningValues[OpeningField]) =>
        Math.max(...(value as OpeningValues["hours"]).map(closingMinute));
      best.sort((a, b) => closes(a.value) - closes(b.value));
    }
    const first = best[0]?.value;
    const differs = best.some(({ value }) => first !== undefined && openingValuesConflict(field, first, value));
    const unresolved = best.length === 0 && (uncertain.get(field)?.length ?? 0) > 0;
    const status: OpeningStatus = unresolved ? "needs_confirmation" : differs ? "conflicting" : best.length ? "verified" : "not_found";
    let value = status === "verified" ? first : undefined;
    if (value && field === "closure") value = { ...(value as OpeningValues["closure"]), holiday_exception: best.some((v) => (v.value as OpeningValues["closure"]).holiday_exception) };
    const citations = unresolved ? uncertain.get(field)! : best.filter((v) => status !== "verified" || field === "closure" || JSON.stringify(v.value) === JSON.stringify(value)).map((v) => v.citation);
    const id = openingFactId({ city, name, placeId, field, status, value, citations });
    return { id, policy_version: OPENING_POLICY_VERSION, city, name, place_id: placeId, field, status, value, sources: citations, observed_at: now,
      coverage: factCoverage(field, citations, status),
      ...(differs ? { alternatives: best.slice(0, 8).map((candidate) => ({ value: candidate.value, sources: [candidate.citation] })) } : {}) } as OpeningFact;
  });
  return applyOpeningCoherence(facts, now);
}

function openingFactId(input: {
  readonly city: string;
  readonly name: string;
  readonly placeId?: string;
  readonly field: OpeningField;
  readonly status: OpeningStatus;
  readonly value: OpeningValues[OpeningField] | undefined;
  readonly citations: readonly OpeningCitation[];
}): string {
  return createHash("sha256").update(JSON.stringify([
    OPENING_POLICY_VERSION, input.city, input.placeId ?? input.name, input.field, input.status, input.value,
    input.citations.map((source) => [source.url, source.kind, source.quote]),
  ])).digest("hex").slice(0, 20);
}

function withOpeningState(fact: OpeningFact, status: OpeningStatus): OpeningFact {
  return {
    ...fact,
    status,
    value: undefined,
    coverage: "unknown",
    id: openingFactId({ city: fact.city, name: fact.name, placeId: fact.place_id, field: fact.field, status, value: undefined, citations: fact.sources }),
  } as OpeningFact;
}

/** 摘要来源、旧日期和跨字段矛盾不能悄悄变成已核验事实。 */
function applyOpeningCoherence(facts: readonly OpeningFact[], now: number): OpeningFact[] {
  const byField = new Map<OpeningField, OpeningFact>(facts.map((fact) => [fact.field, fact]));
  const rawHours = byField.get("hours");
  const last = byField.get("last_admission");
  const staleBefore = now - 365 * 86_400_000;
  const staleThreshold = chinaDate.format(staleBefore);
  const weak = (fact: OpeningFact): boolean => fact.sources.length > 0 && fact.sources.every((source) =>
    isWeakOpeningSource({ title: source.title, snippet: source.quote, url: source.url, kind: source.kind, content_kind: source.content_kind, ...(source.published_at === undefined ? {} : { published_at: source.published_at }) }));
  const staleCited = (fact: OpeningFact): boolean => fact.sources.length > 0 && fact.sources.every((source) => source.published_at !== undefined && source.published_at < staleBefore);

  for (const fact of facts) if (fact.status === "verified" && fact.sources.length && fact.sources.every(isUntrustedDocument)) {
    byField.set(fact.field, withOpeningState(fact, "needs_confirmation"));
  }

  if (rawHours?.status === "verified" && rawHours.value) {
    const rules = rawHours.value as OpeningValues["hours"];
    const staleStart = rules.length > 0 && rules.every((rule) => rule.start_date !== undefined && rule.end_date === undefined && rule.start_date < staleThreshold);
    const shortWindow = rules.length === 1 && rules[0]!.closes !== "24:00" && closingMinute(rules[0]!) - clockMinutes(rules[0]!.opens) <= 60;
    if (staleStart || staleCited(rawHours) || weak(rawHours) || shortWindow) byField.set("hours", withOpeningState(rawHours, "needs_confirmation"));
  }

  if (last?.status === "verified" && last.value) {
    if (staleCited(last) || weak(last)) {
      byField.set("last_admission", withOpeningState(last, "needs_confirmation"));
    } else if (rawHours?.status === "verified" && rawHours.value) {
      const rules = rawHours.value as OpeningValues["hours"];
      const closes = Math.max(...rules.map(closingMinute));
      const opens = Math.min(...rules.map((rule) => clockMinutes(rule.opens)));
      const admission = last.value as OpeningValues["last_admission"];
      const times = typeof admission === "string" ? [admission] : admission.map((rule) => rule.time);
      if (times.some((value) => clockMinutes(value) >= closes || clockMinutes(value) <= opens)) byField.set("last_admission", withOpeningState(last, "conflicting"));
    }
  }

  return facts.map((fact) => byField.get(fact.field) ?? fact);
}

function openingValuesConflict(field: OpeningField, a: OpeningValues[OpeningField], b: OpeningValues[OpeningField]): boolean {
  if (field === "hours") {
    const byDay = (value: OpeningValues[OpeningField]) => {
      const slots = new Map<string, Set<string>>();
      for (const rule of value as OpeningValues["hours"]) for (const weekday of rule.weekdays ?? WEEKDAYS) {
        const key = `${scopeKey({ ...rule, weekdays: undefined })}:${weekday}`;
        const times = slots.get(key) ?? new Set<string>();
        times.add(`${rule.opens}-${rule.closes}`); slots.set(key, times);
      }
      return slots;
    };
    const right = byDay(b);
    return [...byDay(a)].some(([key, times]) => {
      const matching = right.get(key);
      return matching !== undefined && (times.size !== matching.size || [...times].some((value) => !matching.has(value)));
    });
  }
  if (field === "last_admission") {
    const byDay = (value: OpeningValues[OpeningField]) => {
      const rules = typeof value === "string" ? [{ time: value }] : value as readonly AdmissionRule[];
      const slots = new Map<string, Set<string>>();
      for (const rule of rules) for (const weekday of rule.weekdays ?? WEEKDAYS) {
        const key = `${scopeKey({ ...rule, weekdays: undefined })}:${weekday}`;
        const times = slots.get(key) ?? new Set<string>();
        times.add(rule.time);
        slots.set(key, times);
      }
      return slots;
    };
    // 常规与限时安排可以不同。只比较同一日期范围内双方都给出的星期时段。
    const right = byDay(b);
    return [...byDay(a)].some(([key, times]) => {
      const matching = right.get(key);
      return matching !== undefined && (times.size !== matching.size || [...times].some((time) => !matching.has(time)));
    });
  }
  if (field === "closure") {
    const days = (value: OpeningValues[OpeningField]) => [...(value as OpeningValues["closure"]).closed_on].sort().join(",");
    return days(a) !== days(b);
  }
  return JSON.stringify(a) !== JSON.stringify(b);
}

export function ruleApplies(rule: TimeRule, day?: string): boolean { return scopeApplies(rule, day); }
export function lastAdmissionFor(fact: OpeningFact | undefined, day?: string): string | undefined {
  if (fact?.field !== "last_admission" || fact.status !== "verified" || !fact.value) return undefined;
  if (typeof fact.value === "string") return fact.value;
  const values = new Set(fact.value.filter((r) => scopeApplies(r, day)).map((r) => r.time));
  return values.size === 1 ? [...values][0] : undefined;
}
export function openingHoursFor(fact: OpeningFact | undefined, day?: string, admission?: OpeningFact): ItineraryOpeningHours | undefined {
  if (fact?.field !== "hours" || fact.status !== "verified" || !fact.value) return undefined;
  const applicable = fact.value.filter((rule) => ruleApplies(rule, day));
  if (!applicable.length) return undefined;
  const rules: TimeRule[] = [];
  for (const rule of applicable.sort((a, b) => closingMinute(a) - closingMinute(b))) {
    const overlaps = rules.some((chosen) => Math.max(clockMinutes(chosen.opens), clockMinutes(rule.opens))
      < Math.min(closingMinute(chosen), closingMinute(rule)));
    if (!overlaps) rules.push(rule);
  }
  rules.sort((a, b) => a.opens.localeCompare(b.opens));
  const lastAdmission = lastAdmissionFor(admission, day);
  return { opens: rules[0]!.opens, closes: rules[0]!.closes, intervals: rules.map(({ opens, closes }) => ({ opens, closes })), source: fact.sources[0]?.url ?? fact.sources[0]?.kind,
    ...(fact.coverage === undefined || fact.coverage === "unknown" ? {} : { coverage: fact.coverage }),
    ...(lastAdmission ? { last_admission: lastAdmission } : {}) };
}

export function validOpeningFact(value: unknown): value is OpeningFact {
  if (!value || typeof value !== "object") return false;
  const r = value as OpeningFact;
  // 旧时段和入场字段可能把相邻标签绑定到错误时刻，须重新查询。
  const compatible = r.policy_version === OPENING_POLICY_VERSION || r.policy_version === 13 && r.field !== "hours";
  if (!compatible || typeof r.id !== "string" || typeof r.city !== "string" || typeof r.name !== "string" || !Number.isFinite(r.observed_at)
    || !OPENING_FIELDS.includes(r.field) || !["verified", "not_found", "conflicting", "needs_confirmation"].includes(r.status) || !Array.isArray(r.sources)
    || !r.sources.every((s) => s && ["official", "government", "platform", "amap", "osm", "search"].includes(s.kind) && typeof s.quote === "string")) return false;
  if (r.coverage !== undefined && !["source_declared", "partial", "unknown"].includes(r.coverage)) return false;
  if (r.alternatives !== undefined && (!Array.isArray(r.alternatives) || r.alternatives.length > 8 || !r.alternatives.every((entry) => {
    if (!entry || !Array.isArray(entry.sources)) return false;
    return validOpeningFact({ ...r, alternatives: undefined, status: "verified", value: entry.value, sources: entry.sources });
  }))) return false;
  if (r.status !== "verified") return r.value === undefined;
  if (r.field === "hours") return Array.isArray(r.value) && r.value.length > 0 && r.value.every((v) => Boolean(v && time(v.opens) && v.opens !== "24:00" && time(v.closes) && v.opens !== v.closes && validScope(v)));
  if (r.field === "closure") return Boolean(r.value && Array.isArray(r.value.closed_on) && r.value.closed_on.every((d) => (WEEKDAYS as readonly string[]).includes(d)) && typeof r.value.holiday_exception === "boolean" && validScope(r.value));
  if (r.field === "last_admission") return typeof r.value === "string" ? Boolean(time(r.value) && r.value !== "24:00")
    : Array.isArray(r.value) && r.value.length > 0 && r.value.every((v) => v && time(v.time) && v.time !== "24:00" && validScope(v));
  if (r.field === "sessions") return Array.isArray(r.value) && r.value.every((v) => v && time(v.starts) && (!v.ends || time(v.ends)));
  return Boolean(r.value && Array.isArray(r.value.closed_dates) && r.value.closed_dates.every((v) => date(v)) && Array.isArray(r.value.closed_ranges) && r.value.closed_ranges.every((v) => date(v.start) && (v.end === undefined || (date(v.end) && v.start <= v.end))));
}
