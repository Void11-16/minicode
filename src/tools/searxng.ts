import { observeProviderError } from "../core/tool-diagnostics.ts";
import { externalEnvironment } from "../core/external-environment.ts";
import { cancellableFetch } from "./travel-request.ts";
import { readOpeningPage } from "./opening-page.ts";
import { cleanHtml } from "./place-search.ts";
import type { OpeningSource } from "./opening-facts.ts";
import type { PlaceSearchProvider } from "./place-sources.ts";

export const DEFAULT_SEARXNG_ENGINES = "yandex,yahoo,360search";

/** 端点来自宿主配置，不接受模型传参。未配置时保留现有搜索。 */
export function createSearxngProvider(options: {
  readonly url?: string;
  readonly engines?: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly cooldownMs?: number;
} = {}): PlaceSearchProvider | undefined {
  if (!options.url?.trim()) return undefined;
  const endpoint = new URL(options.url.trim());
  if (!/^https?:$/.test(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error("SearXNG 地址须为不含凭据、查询参数的 HTTP(S) 地址");
  if (!endpoint.pathname.endsWith("/search")) endpoint.pathname = `${endpoint.pathname.replace(/\/$/, "")}/search`;
  const engines = options.engines?.trim() || DEFAULT_SEARXNG_ENGINES;
  if (!/^[a-zA-Z0-9_, -]{1,200}$/.test(engines)) throw new Error("SearXNG engines 配置不合法");
  let unavailableUntil = 0;
  return {
    name: "searxng",
    // 固定外部世界目前提供原有SERP，不让自动装配的在线源污染可复现实验。
    available: () => !externalEnvironment() && Date.now() >= unavailableUntil,
    async search(query, { maxResults, signal }) {
      const url = new URL(endpoint);
      for (const [key, value] of Object.entries({ q: query, format: "json", engines, language: "zh-CN", safesearch: "0" })) url.searchParams.set(key, value);
      try {
        const response = await cancellableFetch(options.fetch ?? fetch, signal)(url, { signal: AbortSignal.timeout(options.timeoutMs ?? 10_000), headers: { Accept: "application/json" } });
        if (!response.ok) { await response.body?.cancel(); throw new Error(`HTTP ${response.status}`); }
        const data: unknown = JSON.parse(await readOpeningPage(response, 1_000_000));
        if (!data || typeof data !== "object" || !Array.isArray((data as { results?: unknown }).results)) throw new Error("JSON schema: 缺少 results 数组");
        const payload = data as { results: unknown[]; unresponsive_engines?: unknown };
        if (Array.isArray(payload.unresponsive_engines)) for (const item of payload.unresponsive_engines.slice(0, 15)) {
          if (!Array.isArray(item) || typeof item[0] !== "string" || typeof item[1] !== "string") continue;
          observeProviderError(`searxng-${item[0].replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24)}`, item[1].toUpperCase().replace(/[^A-Z0-9]+/g, "_").slice(0, 40));
        }
        const sources: OpeningSource[] = [];
        for (const raw of payload.results.slice(0, 80)) {
          if (!raw || typeof raw !== "object") continue;
          const row = raw as Record<string, unknown>;
          if (typeof row.url !== "string" || typeof row.title !== "string" || row.content !== undefined && typeof row.content !== "string") continue;
          let link: URL;
          try { link = new URL(row.url); } catch { continue; }
          if (!/^https?:$/.test(link.protocol) || link.username || link.password) continue;
          const via = Array.isArray(row.engines) ? row.engines.filter((v): v is string => typeof v === "string").slice(0, 8) : typeof row.engine === "string" ? [row.engine] : [];
          sources.push({ title: cleanHtml(row.title).slice(0, 500), snippet: cleanHtml(row.content ?? "").slice(0, 4000), url: link.href,
            engine: `searxng:${via.join(",") || "unknown"}`, content_kind: "snippet" });
          if (sources.length >= Math.min(40, Math.max(1, maxResults))) break;
        }
        if (payload.results.length && !sources.length) throw new Error("JSON schema: 结果均缺少有效标题或 URL");
        if (!sources.length && Array.isArray(payload.unresponsive_engines) && payload.unresponsive_engines.length) throw new Error("上游未返回有效来源");
        unavailableUntil = 0;
        return sources;
      } catch (error) {
        // 用户取消不能毒化全局供应商状态；服务故障短暂退避，后续调用直接使用旧搜索。
        signal?.throwIfAborted();
        unavailableUntil = Date.now() + (options.cooldownMs ?? 30_000);
        throw error;
      }
    },
  };
}
