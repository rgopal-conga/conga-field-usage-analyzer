// Standalone (local Node.js) host. Only this file may use Node APIs; the API itself
// lives in api.js so the Chrome extension runs exactly the same code in the browser.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CongaApiError } from './congaClient.js';
import { createApi } from './api.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const publicDir = normalize(join(here, '..', 'public'));
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

function securityHeaders(contentType = 'application/json; charset=utf-8') {
  return { 'Content-Type': contentType, 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store, max-age=0', Pragma: 'no-cache', Expires: '0', 'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'" };
}
function send(response, status, body, headers = {}) {
  response.writeHead(status, { ...securityHeaders(), ...headers });
  response.end(typeof body === 'string' ? body : JSON.stringify(body));
}
async function readJson(request) {
  let text = '';
  for await (const chunk of request) { text += chunk; if (text.length > 32_768) throw new CongaApiError('Request body too large', 413); }
  try { return text ? JSON.parse(text) : {}; } catch { throw new CongaApiError('Invalid JSON body', 400); }
}
async function serveStatic(pathname, response) {
  const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
  const target = normalize(join(publicDir, relative));
  // Compare with a trailing separator so a sibling folder such as public-x cannot match.
  if (!target.startsWith(publicDir + sep)) return send(response, 403, { error: 'Forbidden' });
  try { const content = await readFile(target); response.writeHead(200, securityHeaders(mime[extname(target)] ?? 'application/octet-stream')); response.end(content); }
  catch { send(response, 404, { error: 'Not found' }); }
}

// Local-only by default. HOST=0.0.0.0 (or another address) exposes the site on the network; the bearer
// token then travels over plain HTTP, so only do that behind TLS.
export const DEFAULT_HOST = '127.0.0.1';
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const isLoopbackAddress = (host) => ['localhost', '127.0.0.1', '::1', '[::1]'].includes(String(host ?? '').toLowerCase());

// Host / Origin / Content-Type checks for /api/ requests. Blocks other websites (cross-site POSTs and DNS
// rebinding) from driving the local server. Returns an error { status, message } or null.
export function apiRequestProblem(request, { localOnly = true } = {}) {
  const hostHeader = String(request.headers.host ?? '').toLowerCase();
  let hostname = '';
  try { hostname = new URL(`http://${hostHeader}`).hostname; } catch { return { status: 421, message: 'Invalid Host header' }; }
  if (!hostHeader || (localOnly && !LOOPBACK_HOSTNAMES.has(hostname))) return { status: 421, message: 'Requests must use localhost' };
  const origin = request.headers.origin;
  if (origin !== undefined && origin !== `http://${hostHeader}`) return { status: 403, message: 'Cross-origin requests are not allowed' };
  const fetchSite = request.headers['sec-fetch-site'];
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return { status: 403, message: 'Cross-origin requests are not allowed' };
  if (request.method === 'POST' && !/^application\/json\s*(;|$)/i.test(String(request.headers['content-type'] ?? ''))) {
    return { status: 415, message: 'Content-Type must be application/json' };
  }
  return null;
}

export function createAppServer({ fetchImpl = fetch, platformUrlOptions = {}, linkTemplates, env = process.env, host } = {}) {
  const api = createApi({ fetchImpl, platformUrlOptions, linkTemplates, env, runtime: 'standalone' });
  const localOnly = isLoopbackAddress(host ?? env.HOST ?? DEFAULT_HOST);
  return createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    try {
      if (api.isApiPath(url.pathname)) {
        const problem = apiRequestProblem(request, { localOnly });
        if (problem) return send(response, problem.status, { error: problem.message });
        const body = request.method === 'POST' ? await readJson(request) : undefined;
        const result = await api.handle({ method: request.method, pathname: url.pathname, body });
        return send(response, result.status, result.body);
      }
      return serveStatic(url.pathname, response);
    } catch (error) {
      console.error(error.name, error.message);
      // Only our own CongaApiError messages are shown; anything else may carry internal details.
      if (error instanceof CongaApiError) return send(response, error.status, { error: error.message });
      return send(response, 500, { error: 'Unexpected server error' });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { process.loadEnvFile?.(); } catch { /* .env is optional */ }
  const port = Number(process.env.PORT ?? 4100);
  const host = process.env.HOST?.trim() || DEFAULT_HOST;
  createAppServer({ host }).listen(port, host, () => {
    console.log(`Conga Field Usage Analyzer running at http://localhost:${port}`);
    if (!isLoopbackAddress(host)) console.warn(`WARNING: listening on ${host}. Other machines can reach this site and bearer tokens cross the network over plain HTTP. Use only behind TLS.`);
  });
}
