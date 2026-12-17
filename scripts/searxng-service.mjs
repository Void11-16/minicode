import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const action = process.argv[2] ?? 'up';
if (!['up', 'down', 'status'].includes(action)) throw new Error('Use up / down / status');
const directory = join(root, '.minicode/searxng');
if (action === 'up') {
  await mkdir(directory, { recursive: true });
  const template = await readFile(join(root, 'deploy/searxng/settings.template.yml'), 'utf8');
  // Preserve the local secret when updating the checked-in engine configuration.
  let secret;
  try { secret = /secret_key: "([a-f0-9]{64})"/.exec(await readFile(join(directory, 'settings.yml'), 'utf8'))?.[1]; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  await writeFile(join(directory, 'settings.yml'), template.replace('__LOCAL_SECRET__', secret ?? randomBytes(32).toString('hex')));
}
const args = ['compose', '-f', join(root, 'deploy/searxng/compose.yaml'), ...(action === 'up' ? ['up', '-d'] : action === 'down' ? ['down'] : ['ps'])];
const command = spawnSync('docker', args, { cwd: root, stdio: 'inherit' });
if (command.error) throw command.error;
if (command.status !== 0) process.exit(command.status ?? 1);
if (action === 'up') {
  let ready = false;
  for (let i = 0; i < 30; i++) {
    try {
      const response = await fetch('http://127.0.0.1:18888/config', { signal: AbortSignal.timeout(1000) });
      const value = response.ok ? await response.json() : undefined;
      ready = Array.isArray(value?.engines);
      if (ready) break;
    } catch { /* service is starting */ }
    await delay(300);
  }
  if (!ready) throw new Error('SearXNG did not become ready; inspect npm run search:status and Docker logs');
  // HTTP存活不足以证明上游可用；中性查询也让Yahoo完成其正常的会话初始化。
  const healthUrl = new URL('http://127.0.0.1:18888/search');
  for (const [key, value] of Object.entries({ q: 'SearXNG', format: 'json', engines: 'yandex,yahoo,360search', language: 'zh-CN', safesearch: '0' })) healthUrl.searchParams.set(key, value);
  const searchResponse = await fetch(healthUrl, { signal: AbortSignal.timeout(12_000) });
  const health = searchResponse.ok ? await searchResponse.json() : undefined;
  if (!Array.isArray(health?.results) || !health.results.length) throw new Error('SearXNG HTTP is up but search health check returned no results; app configuration was not changed');
  const responding = [...new Set(health.results.flatMap((row) => Array.isArray(row.engines) ? row.engines : []))];
  await writeFile(join(directory, 'health.json'), JSON.stringify({ observed_at: new Date().toISOString(), result_count: health.results.length,
    responding_engines: responding, unresponsive_engines: health.unresponsive_engines ?? [] }, null, 2) + '\n');
  console.log('Search health check returned results from: ' + responding.join(', '));
  const file = join(root, '.minicode/config.json');
  let config = {};
  try { config = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Existing app config must be an object');
  // Merge only the new fields; never print or replace unrelated credentials.
  config.searxngUrl ??= 'http://127.0.0.1:18888';
  config.searxngEngines ??= 'yandex,yahoo,360search';
  const temporary = file + '.searxng.tmp';
  await writeFile(temporary, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  const { rename } = await import('node:fs/promises');
  await rename(temporary, file);
  console.log('SearXNG is ready. New Web / CLI / MCP processes use configured SearXNG first, then the existing search fallback.');
  console.log('Restart an already running Web / MCP process to load its new configuration.');
}
