// Replays frozen failed visit-info calls without a planner or changes to acceptance.
// node scripts/eval-search-failures.mjs <run-directory> [--engines=...]
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createVisitInfoTool } from '../src/tools/place-visit-info.ts';
import { PlaceSourceClient } from '../src/tools/place-sources.ts';
import { extractOpeningFacts, sourceKind } from '../src/tools/opening-facts.ts';
import { cleanHtml, filterPlaceSources } from '../src/tools/place-search.ts';
import { ToolDiagnostics } from '../src/core/tool-diagnostics.ts';
import { createSearxngProvider } from '../src/tools/searxng.ts';
import { readOpeningPage } from '../src/tools/opening-page.ts';

const directory = resolve(process.argv[2]);
const engines = process.argv.find((s) => s.startsWith('--engines='))?.slice(10) ?? 'bing,baidu,duckduckgo,360search';
const endpoint = process.env.SEARXNG_TEST_URL ?? 'http://127.0.0.1:18888/search';
const productionProvider = process.argv.includes('--production-provider');
if (await stat(join(directory, 'results.json')).catch(() => undefined)) throw new Error('Use a fresh run directory; previous results must not be overwritten');
const samples = JSON.parse(await readFile(join(directory, 'samples.json'), 'utf8'));
const httpScope = new AsyncLocalStorage();
const nativeFetch = globalThis.fetch;
// Only observes actual search requests. The collector still uses its hardened
// fetchPublicOpeningPage path for content pages, including DNS/address checks.
globalThis.fetch = async (input, init) => {
  const observations = httpScope.getStore();
  if (!observations) return nativeFetch(input, init);
  const entry = { url: input instanceof Request ? input.url : String(input), started_at: new Date().toISOString() };
  observations.push(entry);
  const started = performance.now();
  try {
    const response = await nativeFetch(input, init);
    entry.status = response.status;
    entry.response_url = response.url;
    return response;
  } catch (error) {
    entry.error = error instanceof Error ? error.message : String(error);
    throw error;
  } finally { entry.duration_ms = Math.round(performance.now() - started); }
};

class ObservedSources extends PlaceSourceClient {
  result;
  async collect(options, ctx) {
    this.result = await super.collect(options, ctx);
    return this.result;
  }
}

function summarize(rows) {
  return ['current', 'searxng_first'].map((backend) => {
    const values = rows.filter((r) => r.backend === backend);
    const extracted = values.flatMap((r) => r.extracted_fields ?? []);
    return {
      backend, calls: values.length,
      sources_returned: values.filter((r) => r.lookup?.sources?.length).length,
      bodies_returned: values.filter((r) => r.lookup?.sources?.some((s) => s.content_kind === 'page')).length,
      any_opening_field: values.filter((r) => r.extracted_fields?.length).length,
      all_requested_opening_fields: values.filter((r) => r.extracted_fields?.length === r.requested_opening_fields.length).length,
      requested_opening_fields: values.reduce((n, r) => n + r.requested_opening_fields.length, 0),
      extracted_opening_fields: extracted.length,
      field_counts: Object.fromEntries([...new Set(extracted)].map((f) => [f, extracted.filter((s) => s === f).length])),
      requests: values.reduce((n, r) => n + (r.lookup?.requests ?? 0), 0),
      avg_ms: Math.round(values.reduce((n, r) => n + r.duration_ms, 0) / Math.max(1, values.length)),
      median_ms: [...values.map((r) => r.duration_ms)].sort((a, b) => a - b)[Math.floor(values.length / 2)],
      local_deadlines: values.filter((r) => r.error).length,
      provider_returned_sources: values.filter((r) => r.provider?.some((p) => p.sources?.length)).length,
      verified_fields_with_provider_citation: values.reduce((n, r) => n + (r.field_provenance?.filter((f) => f.searxng_citation).length ?? 0), 0),
    };
  });
}

async function run(sample, backend) {
  const raw = [], requests = [], diagnostics = new ToolDiagnostics();
  let provider = backend === 'current' ? undefined : {
    name: 'searxng',
    async search(query, options) {
      const observation = { query, engines, requested_at: new Date().toISOString() };
      raw.push(observation);
      const started = performance.now();
      const url = new URL(endpoint);
      for (const [key, value] of Object.entries({ q: query, format: 'json', engines, language: 'zh-CN', safesearch: '0' })) url.searchParams.set(key, value);
      try {
        const response = await fetch(url, { signal: AbortSignal.any([options.signal, AbortSignal.timeout(12_000)].filter(Boolean)) });
        observation.status = response.status;
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        observation.response = await response.json();
        const sources = (observation.response.results ?? []).filter((r) => typeof r.url === 'string' && /^https?:/.test(r.url))
          .slice(0, options.maxResults).map((r) => ({ title: cleanHtml(String(r.title ?? '')), snippet: cleanHtml(String(r.content ?? '')), url: r.url,
            engine: `searxng:${(r.engines ?? [r.engine ?? 'unknown']).join(',')}`, content_kind: 'snippet' }));
        observation.sources = sources;
        return sources;
      } catch (error) {
        observation.error = error instanceof Error ? error.message : String(error);
        throw error;
      } finally { observation.duration_ms = Math.round(performance.now() - started); }
    },
  };
  if (backend !== 'current' && productionProvider) {
    const actual = createSearxngProvider({ url: endpoint, engines, fetch: async (input, init) => {
      const query = new URL(String(input)).searchParams.get('q');
      const observation = { query, engines, requested_at: new Date().toISOString() };
      raw.push(observation);
      const started = performance.now();
      try {
        const response = await fetch(input, init);
        observation.status = response.status;
        if (response.ok) observation.response = JSON.parse(await readOpeningPage(response.clone(), 1_000_000));
        return response;
      } catch (error) {
        observation.error = error instanceof Error ? error.message : String(error);
        throw error;
      } finally { observation.duration_ms = Math.round(performance.now() - started); }
    } });
    provider = { name: actual.name, available: actual.available, async search(query, options) {
      const sources = await actual.search(query, options);
      if (raw.length) raw.at(-1).sources = sources;
      return sources;
    } };
  }
  const client = new ObservedSources(fetch, provider);
  const tool = createVisitInfoTool(fetch, provider, client);
  const started = performance.now();
  const row = { id: sample.id, backend, args: sample.args, started_at: new Date().toISOString(),
    requested_opening_fields: sample.args.fields.filter((f) => f !== 'visit_duration') };
  try {
    const execution = await httpScope.run(requests, () => diagnostics.run({ id: `${sample.id}-${backend}`, name: tool.name, arguments: JSON.stringify(sample.args) }, 1,
      async () => ({ output: await tool.execute(sample.args, { workspace: process.cwd(), queryAttempts: new Map(), signal: AbortSignal.timeout(50_000) }) })));
    row.output = execution.output;
  } catch (error) { row.error = error instanceof Error ? error.message : String(error); }
  row.duration_ms = Math.round(performance.now() - started);
  row.lookup = client.result;
  row.diagnostics = diagnostics.records[0];
  row.extracted_fields = [...new Set(row.diagnostics?.opening_fields?.extracted ?? [])];
  row.facts = client.result ? extractOpeningFacts(sample.args.city ?? '', sample.args.place, client.result.sources, row.requested_opening_fields, undefined, client.result.observedAt) : [];
  row.provider = raw;
  row.search_http = requests;
  row.field_provenance = row.extracted_fields.map((field) => {
    const fact = row.facts.find((f) => f.field === field && f.status === 'verified');
    return { field, searxng_citation: fact?.sources.some((citation) => client.result.sources.some((s) => s.url === citation.url && s.engine?.startsWith('searxng:'))) ?? false,
      citations: fact?.sources.map((s) => ({ url: s.url, kind: s.kind, quote: s.quote })) ?? [] };
  });
  row.reliable_classified_sources = client.result?.sources.filter((s) => ['official', 'government'].includes(sourceKind(s))).length ?? 0;
  row.provider_relevant_top5 = raw.reduce((n, p) => n + filterPlaceSources(p.sources ?? [], sample.args.place, sample.args.city ?? '', false, true).length, 0);
  await writeFile(join(directory, 'calls', `${sample.id}-${backend}.json`), JSON.stringify(row, null, 2) + '\n');
  console.log(JSON.stringify({ id: row.id, place: sample.args.place, backend, sources: row.lookup?.sources.length ?? 0,
    bodies: row.lookup?.sources.filter((s) => s.content_kind === 'page').length ?? 0, extracted: row.extracted_fields, ms: row.duration_ms,
    upstream_errors: raw.flatMap((p) => p.response?.unresponsive_engines ?? []), errors: row.lookup?.errors, error: row.error }));
  return row;
}

await mkdir(join(directory, 'calls'), { recursive: true });
const rows = [];
let checkpoint = Promise.resolve();
let next = 0;
async function worker() {
  while (next < samples.length) {
    const index = next++, sample = samples[index];
    const order = index % 2 === 0 ? ['current', 'searxng_first'] : ['searxng_first', 'current'];
    for (const backend of order) {
      rows.push(await run(sample, backend));
      checkpoint = checkpoint.then(() => writeFile(join(directory, 'results.json'), JSON.stringify({ engines, endpoint, productionProvider, complete: false, rows, summary: summarize(rows) }, null, 2) + '\n'));
      await checkpoint;
    }
  }
}
await Promise.all([worker(), worker()]);
await writeFile(join(directory, 'results.json'), JSON.stringify({ engines, endpoint, productionProvider, complete: true, rows, summary: summarize(rows) }, null, 2) + '\n');
console.log(JSON.stringify({ complete: true, summary: summarize(rows) }));
