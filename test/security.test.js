// Security hardening: local-only server, cross-site request blocking, generic errors, call timeouts,
// response/download size caps, ZIP limits, static path checks and HTTPS-only reference links.
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { after, before, test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { apiRequestProblem, createAppServer, DEFAULT_HOST } from '../server/index.js';
import { createApi } from '../server/api.js';
import { CongaApiError, CongaClient } from '../server/congaClient.js';
import { buildReferenceUrl } from '../server/referenceLinks.js';
import { readZipTextEntries } from '../server/zipReader.js';

function makeZip(files) {
  const locals = []; const centrals = []; let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8'); const compressed = deflateRawSync(data); const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, compressed); centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + compressed.length;
  }
  const centralBuffer = Buffer.concat(centrals);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralBuffer.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuffer, end]);
}

let app; let port;
before(async () => {
  app = createAppServer({ fetchImpl: async () => new Response('{"Data":[]}', { status: 200 }) });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  port = app.address().port;
});
after(() => app?.close());

// Raw HTTP so the Host / Origin / Content-Type headers can be set freely.
function raw(path, { method = 'POST', headers = {}, body = '{}' } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', ...headers } }, (res) => {
      let text = ''; res.on('data', (chunk) => { text += chunk; }); res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject); if (method === 'POST') req.write(body); req.end();
  });
}

test('standalone server listens on loopback by default', () => {
  assert.equal(DEFAULT_HOST, '127.0.0.1');
});

test('API accepts same-origin JSON requests on localhost', async () => {
  assert.equal((await raw('/api/config', { method: 'GET' })).status, 200);
  assert.equal((await raw('/api/config', { method: 'GET', headers: { host: `localhost:${port}`, origin: `http://localhost:${port}`, 'sec-fetch-site': 'same-origin' } })).status, 200);
});

test('API rejects cross-site requests, DNS-rebinding hosts and non-JSON posts', async () => {
  const body = JSON.stringify({ platformUrl: 'https://rls.congacloud.com', bearerToken: 'x' });
  assert.equal((await raw('/api/platform/validate', { body, headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await raw('/api/platform/validate', { body, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await raw('/api/platform/validate', { body, headers: { host: `attacker.example:${port}` } })).status, 421);
  assert.equal((await raw('/api/platform/validate', { body, headers: { 'content-type': 'text/plain' } })).status, 415);
  // Static UI is still served for any request that passes path checks.
  assert.equal((await raw('/', { method: 'GET' })).status, 200);
});

test('a server bound to a network address accepts other Host names but still blocks cross-origin requests', () => {
  const req = (headers, method = 'POST') => ({ method, headers: { 'content-type': 'application/json', ...headers } });
  assert.equal(apiRequestProblem(req({ host: 'analyzer.corp.example:4100' }), { localOnly: false }), null);
  assert.equal(apiRequestProblem(req({ host: 'analyzer.corp.example:4100', origin: 'https://evil.example' }), { localOnly: false }).status, 403);
  assert.equal(apiRequestProblem(req({ host: 'analyzer.corp.example:4100' }), { localOnly: true }).status, 421);
  assert.equal(apiRequestProblem(req({ host: '[::1]:4100' }), { localOnly: true }), null);
});

test('static files cannot be read outside the public folder', async () => {
  for (const path of ['/../package.json', '/%2e%2e/package.json', '/..%2fpackage.json', '/../public-x/a.js']) {
    const response = await raw(path, { method: 'GET' });
    assert.ok([403, 404].includes(response.status), `${path} -> ${response.status}`);
    assert.doesNotMatch(response.text, /"name":\s*"conga-field-usage-analyzer"/);
  }
});

test('unexpected errors return a generic message without internal details', async () => {
  const api = createApi({ fetchImpl: async () => { throw new TypeError('internal detail /srv/secret/path'); } });
  const original = console.error; console.error = () => {};
  try {
    const result = await api.handle({ method: 'POST', pathname: '/api/platform/validate', body: { platformUrl: 'https://rls.congacloud.com', bearerToken: 'x' } });
    assert.equal(result.status, 500);
    assert.doesNotMatch(result.body.error, /internal detail|secret/);
  } finally { console.error = original; }
  // Expected (CongaApiError) messages are still shown.
  const invalid = await api.handle({ method: 'POST', pathname: '/api/platform/validate', body: { platformUrl: 'https://evil.example', bearerToken: 'x' } });
  assert.equal(invalid.status, 400); assert.match(invalid.body.error, /allowlist/);
});

const hangingFetch = (url, init) => new Promise((resolve, reject) => {
  init.signal.addEventListener('abort', () => reject(init.signal.reason));
});

test('a Conga call that does not answer in time fails with a timeout error', async () => {
  const client = new CongaClient({ platformUrl: 'https://rls.congacloud.com', accessToken: 't', timeoutMs: 50 }, hangingFetch);
  await assert.rejects(client.validateConnection(), (error) => error instanceof CongaApiError && error.status === 504 && /did not respond/.test(error.message));
  const download = new CongaClient({ platformUrl: 'https://rls.congacloud.com', accessToken: 't', downloadTimeoutMs: 50 }, hangingFetch);
  await assert.rejects(download.downloadCustomCodeProject('P'), (error) => error instanceof CongaApiError && error.status === 504);
});

test('oversized Conga responses and downloads are refused', async () => {
  const big = 'x'.repeat(2000);
  const json = new CongaClient({ platformUrl: 'https://rls.congacloud.com', accessToken: 't', maxResponseBytes: 1000 }, async () => new Response(JSON.stringify({ Data: [big] })));
  await assert.rejects(json.validateConnection(), /exceeded the/);
  const declared = new CongaClient({ platformUrl: 'https://rls.congacloud.com', accessToken: 't', maxDownloadBytes: 1000 }, async () => new Response(big, { headers: { 'content-length': '2000' } }));
  await assert.rejects(declared.downloadCustomCodeProject('P'), /exceeded the/);
  const streamed = new CongaClient({ platformUrl: 'https://rls.congacloud.com', accessToken: 't', maxDownloadBytes: 1000 }, async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } })));
  await assert.rejects(streamed.downloadCustomCodeProject('P'), /exceeded the/);
  const ok = new CongaClient({ platformUrl: 'https://rls.congacloud.com', accessToken: 't' }, async () => new Response('{"Data":[]}'));
  await ok.validateConnection();
});

test('ZIP reader enforces archive, entry-count and total-size limits and rejects corrupt archives', async () => {
  const zip = makeZip({ 'a.cs': 'a'.repeat(600), 'b.cs': 'b'.repeat(600), 'c.cs': 'c' });
  assert.equal((await readZipTextEntries(zip)).length, 3);
  await assert.rejects(readZipTextEntries(zip, undefined, { maxArchiveBytes: 10 }), /too large/);
  await assert.rejects(readZipTextEntries(zip, undefined, { maxEntries: 2 }), /too many entries/);
  await assert.rejects(readZipTextEntries(zip, undefined, { maxTotalBytes: 1000 }), /contents too large/);
  // Central directory pointing past the end of the file.
  const corrupt = Buffer.from(zip); corrupt.writeUInt32LE(corrupt.length + 100, corrupt.length - 6);
  await assert.rejects(readZipTextEntries(corrupt), /Corrupt ZIP/);
  // Entry data pointing past the end of the file.
  const badEntry = makeZip({ 'a.cs': 'abc' });
  const central = badEntry.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  badEntry.writeUInt32LE(0x7fffffff, central + 20);
  await assert.rejects(readZipTextEntries(badEntry), /Corrupt ZIP/);
});

test('connect dialog shows the credentials disclaimer in both modes', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(html, /id="credential-disclaimer"[^>]*>.*no client ID, client secret, API key or password/);
  assert.doesNotMatch(html, /Server-side credentials/);
  assert.match(app, /credential-disclaimer.*directly to the Conga Platform URL/);
});

test('reference links must be HTTPS (plain http only for the connected tenant origin)', () => {
  assert.equal(buildReferenceUrl('{platformUrl}/w/{id}', { platformUrl: 'https://rls.congacloud.com', id: '1' }), 'https://rls.congacloud.com/w/1');
  assert.equal(buildReferenceUrl('http://admin.example/w/{id}', { platformUrl: 'https://rls.congacloud.com', id: '1' }), null);
  assert.equal(buildReferenceUrl('{platformUrl}/w/{id}', { platformUrl: 'http://127.0.0.1:9999', id: '1' }), 'http://127.0.0.1:9999/w/1');
  assert.equal(buildReferenceUrl('https://docs.example/w/{id}', { platformUrl: 'https://rls.congacloud.com', id: '1' }), 'https://docs.example/w/1');
  assert.equal(buildReferenceUrl('javascript:alert({id})', { platformUrl: 'https://rls.congacloud.com', id: '1' }), null);
});
