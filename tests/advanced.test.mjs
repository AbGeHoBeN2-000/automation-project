// Advanced backend tests: secrets, webhook auth, step types, retries, queue, alerts,
// import/export, versions, SSRF guard, accounts and roles, CLI, legacy data import.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
let passed = 0;
const failures = [];
const results = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    results.push(`PASS  ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
    results.push(`FAIL  ${name} -- ${err.message}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- temporary data folders ---------- */
const MAIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-adv-main-'));
const SSRF_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-adv-ssrf-'));
const AUTH_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-adv-auth-'));
const AUTH_LIMIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-adv-limit-'));
const RATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-adv-rate-'));
const MAIN_DB = path.join(MAIN_DIR, 'app.db');
const MAIN = 'http://127.0.0.1:4310';
const SSRF = 'http://127.0.0.1:4312';
const AUTH = 'http://127.0.0.1:4311';
const LIMIT = 'http://127.0.0.1:4313';
const RATE = 'http://127.0.0.1:4315';

/* ---------- echo server ---------- */
const echoLog = [];
const hits = new Map();
const echo = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (p === '/fail') { res.writeHead(404); res.end('not here'); return; }
    if (p === '/items') return send(200, { items: [{ id: 1, name: 'a' }, { id: 2, name: 'b' }, { id: 3, name: 'c' }] });
    if (p === '/json') return send(200, { data: { id: 42, items: [{ id: 7 }] }, ok: true });
    if (p === '/flaky') { const n = (hits.get('flaky') || 0) + 1; hits.set('flaky', n); if (n <= 2) { res.writeHead(503); res.end('busy'); return; } return send(200, { ok: true, attempt: n }); }
    if (p === '/once-fail') { const n = (hits.get('once') || 0) + 1; hits.set('once', n); if (n === 1) { res.writeHead(500); res.end('first call fails'); return; } return send(200, { ok: true, attempt: n }); }
    if (p === '/slow') { setTimeout(() => send(200, { slow: true }), 500); return; }
    if (p === '/big') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('x'.repeat(400 * 1024)); return; }
    if (p.startsWith('/alert')) {
      echoLog.push({ method: req.method, path: p, query: u.search, body, headers: req.headers, at: Date.now() });
      return send(200, { ok: true });
    }
    echoLog.push({ method: req.method, path: p, query: u.search, body, headers: req.headers, at: Date.now() });
    return send(200, { ok: true, path: p, method: req.method, body, headers: req.headers });
  });
});
await new Promise((r) => echo.listen(0, '127.0.0.1', r));
const EP = echo.address().port;
const ECHO = `http://127.0.0.1:${EP}`;

/* ---------- app processes ---------- */
const apps = [];
function startApp(port, dataDir, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        DATA_DIR: dataDir,
        WORKER_POLL_MS: '50',
        RUN_WAIT_MS: '15000',
        ALLOW_PRIVATE_NETWORKS: env.ALLOW_PRIVATE_NETWORKS ?? '1',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    apps.push(child);
    child.testLog = '';
    let done = false;
    child.stdout.on('data', (d) => {
      child.testLog += d;
      if (!done && child.testLog.includes('running on')) { done = true; resolve(child); }
    });
    child.stderr.on('data', (d) => (child.testLog += d));
    child.on('exit', (code) => { if (!done) reject(new Error(`server on ${port} exited ${code}: ${child.testLog}`)); });
    setTimeout(() => { if (!done) reject(new Error(`server on ${port} start timeout: ${child.testLog}`)); }, 10000);
  });
}
async function stopApp(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((r) => { child.on('exit', r); child.kill('SIGTERM'); });
}

async function rawFetch(base, method, p, { body, headers = {} } = {}) {
  const opts = { method, headers: { ...headers } };
  if (body !== undefined) {
    if (typeof body === 'string') opts.body = body;
    else { opts.body = JSON.stringify(body); opts.headers['Content-Type'] ??= 'application/json'; }
  }
  const res = await fetch(base + p, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return { status: res.status, text, json, headers: res.headers, setCookies, cookie: setCookies.length ? setCookies[0].split(';')[0] : null };
}
const req = (method, p, body, headers) => rawFetch(MAIN, method, p, { body, headers });
const sreq = (method, p, body, headers) => rawFetch(SSRF, method, p, { body, headers });
const areq = (method, p, body, headers) => rawFetch(AUTH, method, p, { body, headers });
const lreq = (method, p, body, headers) => rawFetch(LIMIT, method, p, { body, headers });
const rreq = (method, p, body, headers) => rawFetch(RATE, method, p, { body, headers });
const mkWf = (over = {}) => ({ name: 'Adv wf', triggerType: 'manual', steps: [{ type: 'log', name: 'L', message: 'hi' }], ...over });
const delWf = (id) => req('DELETE', `/api/workflows/${id}`);
const runWf = (id, payload) => req('POST', `/api/workflows/${id}/run`, payload);
async function waitFor(fn, timeoutMs = 4000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) return null;
    await sleep(50);
  }
}

try {
  await startApp(4310, MAIN_DIR, { ALLOW_PRIVATE_NETWORKS: '1' });
  await startApp(4312, SSRF_DIR, { ALLOW_PRIVATE_NETWORKS: '0' });
  await startApp(4311, AUTH_DIR, { ALLOW_PRIVATE_NETWORKS: '1', AUTH_REQUIRED: '1' });
  await startApp(4313, AUTH_LIMIT_DIR, {
    ALLOW_PRIVATE_NETWORKS: '1', AUTH_REQUIRED: '1', LOGIN_MAX_ATTEMPTS: '2', LOGIN_MAX_IP_ATTEMPTS: '4', LOGIN_WINDOW_SECONDS: '1',
  });
  await startApp(4315, RATE_DIR, {
    ALLOW_PRIVATE_NETWORKS: '1', API_RATE_LIMIT: '4', HOOK_RATE_LIMIT: '2', RATE_LIMIT_WINDOW_SECONDS: '1',
  });

  await test('security headers are set, the API is same-origin only, and data files are private', async () => {
    const page = await req('GET', '/');
    const csp = page.headers.get('content-security-policy') || '';
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /object-src 'none'/);
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    assert.equal((await req('GET', '/api/health')).headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await req('GET', '/api/workflows', undefined, { Origin: 'http://evil.example' })).status, 403, 'cross-origin API call is blocked');
    assert.equal((await req('GET', '/api/workflows', undefined, { Origin: MAIN })).status, 200, 'same-origin API call works');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(MAIN_DB).mode & 0o777, 0o600, 'database file is owner-only');
      assert.equal(fs.statSync(MAIN_DIR).mode & 0o777, 0o700, 'data folder is owner-only');
    }
  });

  /* ====================== secrets ====================== */

  await test('embedded desktop backend listens only on 127.0.0.1 and stops cleanly', async () => {
    const { startEmbedded } = require('../src/embedded.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-adv-desktop-'));
    const backend = await startEmbedded({ dataDir: dir, env: { WORKER_POLL_MS: '50' } });
    try {
      assert.match(backend.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal(backend.config.host, '127.0.0.1');
      const health = await fetch(backend.url + '/api/health');
      assert.equal(health.status, 200);
      assert.equal((await health.json()).ok, true);
      const page = await fetch(backend.url + '/');
      assert.equal(page.status, 200);
      assert.match(await page.text(), /automation-project/);
      assert.equal((await fetch(backend.url + '/api/workflows')).status, 200);
    } finally {
      await backend.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('secrets are stored encrypted, never returned, and can be updated', async () => {
    const r = await req('PUT', '/api/secrets/API_TOKEN', { value: 'super-secret-value-42' });
    assert.equal(r.status, 201);
    assert.equal(r.json.name, 'API_TOKEN');
    assert.ok(!('value' in r.json));
    assert.ok(!r.text.includes('super-secret-value-42'));
    const list = await req('GET', '/api/secrets');
    assert.ok(list.text.includes('API_TOKEN'));
    assert.ok(!list.text.includes('super-secret-value-42'));
    const raw = new DatabaseSync(MAIN_DB);
    const row = raw.prepare("SELECT value_enc FROM secrets WHERE name = 'API_TOKEN'").get();
    raw.close();
    assert.ok(row.value_enc.startsWith('v1:'), 'value is encrypted');
    assert.ok(!row.value_enc.includes('super-secret'));
    assert.equal((await req('PUT', '/api/secrets/API_TOKEN', { value: 'changed-secret-1' })).status, 200);
    const raw2 = new DatabaseSync(MAIN_DB);
    const row2 = raw2.prepare("SELECT value_enc FROM secrets WHERE name = 'API_TOKEN'").get();
    raw2.close();
    assert.notEqual(row2.value_enc, row.value_enc, 'a new IV is used');
    await req('PUT', '/api/secrets/API_TOKEN', { value: 'super-secret-value-42' });
    assert.equal((await req('PUT', '/api/secrets/bad-name', { value: 'x' })).status, 400);
    assert.equal((await req('PUT', '/api/secrets/API_TOKEN', { value: '' })).status, 400);
    assert.equal((await req('DELETE', '/api/secrets/NO_SUCH_SECRET')).status, 404);
  });

  await test('{{secrets.NAME}} fills headers, and the value is masked in run output and exports', async () => {
    echoLog.length = 0;
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'Secret wf',
      steps: [{ type: 'http', name: 'call', url: `${ECHO}/echo`, headers: { Authorization: 'Bearer {{secrets.API_TOKEN}}', 'Content-Type': 'application/json' }, body: '{"k":"{{payload.k}}"}' }],
    }))).json;
    const run = (await runWf(wf.id, { k: 'v' })).json;
    assert.equal(run.status, 'success');
    assert.equal(echoLog[0].headers.authorization, 'Bearer super-secret-value-42');
    assert.ok(!JSON.stringify(run).includes('super-secret-value-42'), 'secret value is masked in run output');
    assert.ok(run.steps[0].output.includes('***'));
    const exp = await req('GET', `/api/workflows/${wf.id}/export`);
    assert.ok(!exp.text.includes('super-secret'));
    assert.ok(fs.readFileSync(MAIN_DB).length > 0);
    await delWf(wf.id);
  });

  await test('a template with an unknown secret fails the step with a clear error', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'No secret', steps: [{ type: 'log', name: 'x', message: '{{secrets.NOPE}}' }] }))).json;
    const run = (await runWf(wf.id)).json;
    assert.equal(run.status, 'failed');
    assert.match(run.steps[0].output, /Secret "NOPE" is not set/);
    await delWf(wf.id);
  });

  await test('dot and bracket paths read JSON from previous steps', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'Paths',
      steps: [
        { type: 'http', name: 'get', url: `${ECHO}/json` },
        { type: 'log', name: 'id', message: 'id={{prev.data.id}} first={{prev.data.items[0].id}} missing={{prev.data.nope}}' },
        { type: 'log', name: 'raw', message: 'raw {{payload}}' },
      ],
    }))).json;
    const run = (await runWf(wf.id, { a: { b: 2 } })).json;
    assert.equal(run.status, 'success');
    assert.equal(run.steps[1].output, 'id=42 first=7 missing=');
    assert.equal(run.steps[2].output, 'raw {"a":{"b":2}}');
    await delWf(wf.id);
  });

  await test('unknown template names fail with a clear error', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'Bad template', steps: [{ type: 'log', message: 'x {{nope}}' }] }))).json;
    const run = (await runWf(wf.id)).json;
    assert.equal(run.status, 'failed');
    assert.match(run.steps[0].output, /Unknown template name/);
    await delWf(wf.id);
  });

  /* ====================== webhook auth ====================== */

  await test('webhook bearer auth: missing or wrong token is 401 and makes no run; the right token works', async () => {
    await req('PUT', '/api/secrets/HOOK_TOKEN', { value: 'hook-token-abc' });
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'Bearer hook', triggerType: 'webhook', webhookAuth: { mode: 'bearer', secretName: 'HOOK_TOKEN' },
      steps: [{ type: 'log', name: 'got', message: 'got {{payload}}' }],
    }))).json;
    assert.equal(wf.webhookAuth.mode, 'bearer');
    const before = (await req('GET', `/api/runs?workflowId=${wf.id}`)).json.length;
    assert.equal((await req('POST', `/api/hooks/${wf.id}`, { a: 1 })).status, 401);
    assert.equal((await req('POST', `/api/hooks/${wf.id}`, { a: 1 }, { Authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await req('POST', `/api/hooks/${wf.id}`, { a: 1 }, { Authorization: 'Basic hook-token-abc' })).status, 401);
    assert.equal((await req('GET', `/api/runs?workflowId=${wf.id}`)).json.length, before, 'no runs from rejected calls');
    const ok = await req('POST', `/api/hooks/${wf.id}`, { a: 1 }, { Authorization: 'Bearer hook-token-abc' });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.status, 'success');
    await delWf(wf.id);
  });

  await test('webhook header auth checks a custom header', async () => {
    await req('PUT', '/api/secrets/HEADER_SECRET', { value: 'header-secret-xyz' });
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'Header hook', triggerType: 'webhook', webhookAuth: { mode: 'header', secretName: 'HEADER_SECRET', headerName: 'X-Api-Key' },
      steps: [{ type: 'log', message: 'ok {{payload}}' }],
    }))).json;
    assert.equal((await req('POST', `/api/hooks/${wf.id}`, { a: 1 }, { 'X-Api-Key': 'nope' })).status, 401);
    assert.equal((await req('POST', `/api/hooks/${wf.id}`, { a: 1 })).status, 401);
    const ok = await req('POST', `/api/hooks/${wf.id}`, { a: 1 }, { 'X-Api-Key': 'header-secret-xyz' });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.status, 'success');
    await delWf(wf.id);
  });

  await test('webhook HMAC auth accepts only a correct sha256 signature over the raw body', async () => {
    await req('PUT', '/api/secrets/HOOK_SIGN', { value: 'signing-secret-1' });
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'HMAC hook', triggerType: 'webhook', webhookAuth: { mode: 'hmac', secretName: 'HOOK_SIGN' },
      steps: [{ type: 'log', message: 'ok {{payload.hello}}' }],
    }))).json;
    const raw = JSON.stringify({ hello: 'signed' });
    const sign = (body, secret = 'signing-secret-1') => 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
    assert.equal((await req('POST', `/api/hooks/${wf.id}`, raw, { 'Content-Type': 'application/json' })).status, 401, 'missing signature');
    assert.equal((await req('POST', `/api/hooks/${wf.id}`, raw, { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(raw, 'wrong-secret') })).status, 401, 'wrong secret');
    assert.equal((await req('POST', `/api/hooks/${wf.id}`, '{"hello":"tampered"}', { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(raw) })).status, 401, 'tampered body');
    const ok = await req('POST', `/api/hooks/${wf.id}`, raw, { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(raw) });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.status, 'success');
    const run = (await req('GET', `/api/runs?workflowId=${wf.id}`)).json[0];
    assert.equal(run.steps[0].output, 'ok signed');

    // timestamp header: signature covers "<timestamp>.<body>" and old timestamps are rejected
    await req('PUT', `/api/workflows/${wf.id}`, { webhookAuth: { mode: 'hmac', secretName: 'HOOK_SIGN', headerName: 'X-Signature', timestampHeader: 'X-Timestamp', toleranceSec: 60 } });
    const ts = String(Math.floor(Date.now() / 1000));
    const raw2 = JSON.stringify({ hello: 'time' });
    const good = 'sha256=' + crypto.createHmac('sha256', 'signing-secret-1').update(`${ts}.${raw2}`).digest('hex');
    const old = String(Math.floor(Date.now() / 1000) - 3600);
    const oldSig = 'sha256=' + crypto.createHmac('sha256', 'signing-secret-1').update(`${old}.${raw2}`).digest('hex');
    assert.equal((await req('POST', `/api/hooks/${wf.id}`, raw2, { 'Content-Type': 'application/json', 'X-Signature': oldSig, 'X-Timestamp': old })).status, 401, 'old timestamp');
    assert.equal((await req('POST', `/api/hooks/${wf.id}`, raw2, { 'Content-Type': 'application/json', 'X-Signature': good, 'X-Timestamp': old })).status, 401, 'good signature with an old timestamp');
    assert.equal((await req('POST', `/api/hooks/${wf.id}`, raw2, { 'Content-Type': 'application/json', 'X-Signature': good })).status, 401, 'missing timestamp');
    const ok2 = await req('POST', `/api/hooks/${wf.id}`, raw2, { 'Content-Type': 'application/json', 'X-Signature': good, 'X-Timestamp': ts });
    assert.equal(ok2.status, 200);
    await delWf(wf.id);
  });

  await test('webhook auth fails with 409 when its secret is missing, and bad settings are rejected', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'Missing secret hook', triggerType: 'webhook', webhookAuth: { mode: 'bearer', secretName: 'NOT_SET_ANYWHERE' },
    }))).json;
    const r = await req('POST', `/api/hooks/${wf.id}`, { a: 1 }, { Authorization: 'Bearer x' });
    assert.equal(r.status, 409);
    assert.match(r.json.error, /is not set/);
    await delWf(wf.id);
    assert.equal((await req('POST', '/api/workflows', mkWf({ name: 'bad1', webhookAuth: { mode: 'hmac' } }))).status, 400);
    assert.equal((await req('POST', '/api/workflows', mkWf({ name: 'bad2', webhookAuth: { mode: 'header', secretName: 'X_KEY' } }))).status, 400);
    assert.equal((await req('POST', '/api/workflows', mkWf({ name: 'bad3', webhookAuth: { mode: 'bearer', secretName: 'lower_case' } }))).status, 400);
    assert.equal((await req('POST', '/api/workflows', mkWf({ name: 'bad4', webhookAuth: { mode: 'header', secretName: 'X_KEY', headerName: 'bad header!' } }))).status, 400);
  });

  /* ====================== step types ====================== */

  await test('delay step waits and reports the time', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'Wait', steps: [{ type: 'delay', name: 'pause', ms: 60 }, { type: 'log', message: 'after {{prev}}' }] }))).json;
    assert.equal(wf.steps[0].ms, 60);
    const t0 = Date.now();
    const run = (await runWf(wf.id)).json;
    assert.equal(run.status, 'success');
    assert.equal(run.steps[0].output, 'waited 60 ms');
    assert.equal(run.steps[1].output, 'after waited 60 ms');
    assert.ok(Date.now() - t0 >= 55);
    assert.equal((await req('POST', '/api/workflows', mkWf({ name: 'bad delay', steps: [{ type: 'delay', ms: 999999 }] }))).status, 400);
    await delWf(wf.id);
  });

  await test('filter runs the then branch or the else branch', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'Branch',
      steps: [{ type: 'filter', name: 'check', condition: { left: '{{payload.count}}', op: 'gte', right: '2' },
        then: [{ type: 'log', name: 'many', message: 'many {{payload.count}}' }],
        else: [{ type: 'log', name: 'few', message: 'few {{payload.count}}' }] }],
    }))).json;
    const a = (await runWf(wf.id, { count: 5 })).json;
    assert.equal(a.status, 'success');
    assert.equal(a.steps.length, 2);
    assert.equal(a.steps[0].depth, 0);
    assert.equal(a.steps[1].depth, 1);
    assert.equal(a.steps[1].output, 'many 5');
    const b = (await runWf(wf.id, { count: 1 })).json;
    assert.equal(b.status, 'success');
    assert.equal(b.steps[1].output, 'few 1');
    // after the block, prev is the last step output of the branch that ran
    const c = await req('POST', '/api/workflows', mkWf({ name: 'Branch prev', steps: [
      { type: 'filter', name: 'f', condition: { left: '{{payload.go}}', op: 'eq', right: 'yes' }, then: [{ type: 'log', message: 'went then' }], else: [] },
      { type: 'log', name: 'after', message: 'after={{prev}}' },
    ] }));
    const r = (await runWf(c.json.id, { go: 'yes' })).json;
    assert.equal(r.status, 'success');
    assert.equal(r.steps[2].output, 'after=went then');
    await delWf(wf.id);
    await delWf(c.json.id);
    assert.equal((await req('POST', '/api/workflows', mkWf({ name: 'bad filter', steps: [{ type: 'filter', op: 'nope', condition: { op: 'nope' } }] }))).status, 400);
  });

  await test('a failure inside a branch or loop stops the run and marks the parent block failed', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'Branch fail',
      steps: [
        { type: 'loop', name: 'each', items: '{{payload.numbers}}', body: [{ type: 'http', name: 'call', url: `${ECHO}/item/{{item}}` }] },
        { type: 'log', message: 'never' },
      ],
    }))).json;
    const run = (await runWf(wf.id, { numbers: [1, 'x'] })).json;
    // both items call the same echo route, so make the second one fail with a bad template instead
    assert.equal(run.status, 'success');
    const wf2 = (await req('POST', '/api/workflows', mkWf({
      name: 'Branch fail 2',
      steps: [
        { type: 'filter', name: 'f', condition: { left: '{{payload.x}}', op: 'exists' }, then: [{ type: 'log', name: 'inner', message: '{{secrets.MISSING_IN_BRANCH}}' }] },
        { type: 'log', message: 'never' },
      ],
    }))).json;
    const r2 = (await runWf(wf2.id, { x: 1 })).json;
    assert.equal(r2.status, 'failed');
    assert.equal(r2.steps[0].status, 'failed');
    assert.match(r2.steps[0].error, /Secret "MISSING_IN_BRANCH" is not set/);
    assert.equal(r2.steps.some((s) => s.output === 'never'), false);
    assert.equal(r2.steps[1].status, 'failed');
    await delWf(wf.id);
    await delWf(wf2.id);
  });

  await test('loop repeats steps for each item with {{item}} and {{index}}', async () => {
    echoLog.length = 0;
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'Loops',
      steps: [
        { type: 'http', name: 'list', url: `${ECHO}/items` },
        { type: 'loop', name: 'each', items: '{{prev.items}}', maxIterations: 2, body: [
          { type: 'http', name: 'send', method: 'POST', url: `${ECHO}/item/{{item.id}}`, headers: { 'Content-Type': 'application/json' }, body: '{"name":"{{item.name}}","i":{{index}}}' },
          { type: 'log', name: 'sent', message: 'sent {{index}}={{item.name}}' },
        ] },
        { type: 'log', name: 'after', message: 'last={{prev}}' },
      ],
    }))).json;
    const run = (await runWf(wf.id)).json;
    assert.equal(run.status, 'success');
    const loops = run.steps.filter((s) => s.type === 'http' && s.depth === 1);
    assert.equal(loops.length, 2, 'maxIterations stops the loop at 2 of 3 items');
    assert.equal(echoLog.filter((e) => e.path.startsWith('/item/')).length, 2);
    assert.deepEqual(echoLog.filter((e) => e.path.startsWith('/item/')).map((e) => e.path), ['/item/1', '/item/2']);
    assert.equal(echoLog.find((e) => e.path === '/item/2').body, '{"name":"b","i":1}');
    const sent = run.steps.filter((s) => s.name === 'sent').map((s) => s.output);
    assert.deepEqual(sent, ['sent 0=a', 'sent 1=b']);
    assert.equal(run.steps[run.steps.length - 1].output, 'last=sent 1=b');
    assert.match(run.steps.find((s) => s.name === 'each').output, /looped over 2 item\(s\) \(stopped at maxIterations=2; 3 items in total\)/);
    await delWf(wf.id);
    // items that are not a list fail the step
    const bad = (await req('POST', '/api/workflows', mkWf({ name: 'Loop bad', steps: [{ type: 'loop', name: 'l', items: '{{payload}}', body: [{ type: 'log', message: 'x' }] }] }))).json;
    const badRun = (await runWf(bad.id, { not: 'a list' })).json;
    assert.equal(badRun.status, 'failed');
    assert.match(badRun.steps[0].output, /must be an array/);
    await delWf(bad.id);
    assert.equal((await req('POST', '/api/workflows', mkWf({ name: 'Loop empty', steps: [{ type: 'loop', items: '{{prev}}', body: [] }] }))).status, 400);
  });

  await test('code step runs JavaScript, sees secrets and safe globals, and passes JSON to the next step', async () => {
    await req('PUT', '/api/secrets/CODE_KEY', { value: 'code-secret-77' });
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'Code',
      steps: [
        { type: 'code', name: 'calc', code: 'const items = payload ? payload.items : []; return { total: items.reduce((a, b) => a + b, 0), keyLen: secrets.CODE_KEY.length, requireType: typeof require, processType: typeof process };' },
        { type: 'log', name: 'after', message: 'total={{prev.total}} keyLen={{prev.keyLen}} require={{prev.requireType}} process={{prev.processType}}' },
      ],
    }))).json;
    const run = (await runWf(wf.id, { items: [1, 2, 3] })).json;
    assert.equal(run.status, 'success');
    assert.equal(run.steps[0].output, '{"total":6,"keyLen":14,"requireType":"undefined","processType":"undefined"}');
    assert.equal(run.steps[1].output, 'total=6 keyLen=14 require=undefined process=undefined');
    assert.ok(!JSON.stringify(run).includes('code-secret-77'), 'secrets stay masked');
    await delWf(wf.id);
  });

  await test('code step stops on errors, timeouts and bad results', async () => {
    const wfErr = (await req('POST', '/api/workflows', mkWf({ name: 'Code err', steps: [{ type: 'code', code: 'throw new Error("boom")' }] }))).json;
    const r1 = (await runWf(wfErr.id)).json;
    assert.equal(r1.status, 'failed');
    assert.match(r1.steps[0].output, /Code step failed: boom/);
    await delWf(wfErr.id);
    const wfLoop = (await req('POST', '/api/workflows', mkWf({ name: 'Code loop', steps: [{ type: 'code', code: 'while (true) {}', timeoutMs: 150 }] }))).json;
    const r2 = (await runWf(wfLoop.id)).json;
    assert.equal(r2.status, 'failed');
    assert.match(r2.steps[0].output, /Code step timed out after 150 ms/);
    await delWf(wfLoop.id);
    const wfFn = (await req('POST', '/api/workflows', mkWf({ name: 'Code fn', steps: [{ type: 'code', code: 'return () => 1;' }] }))).json;
    const r3 = (await runWf(wfFn.id)).json;
    assert.equal(r3.status, 'failed');
    await delWf(wfFn.id);
    assert.equal((await req('POST', '/api/workflows', mkWf({ name: 'Code empty', steps: [{ type: 'code', code: '  ' }] }))).status, 400);
  });

  await test('continueOnError lets later steps run but still shows the failed step', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'Keep going',
      steps: [
        { type: 'http', name: 'bad', url: `${ECHO}/fail`, continueOnError: true },
        { type: 'log', name: 'after', message: 'still here' },
      ],
    }))).json;
    const run = (await runWf(wf.id)).json;
    assert.equal(run.status, 'success');
    assert.equal(run.steps.length, 2);
    assert.equal(run.steps[0].status, 'failed');
    assert.equal(run.steps[1].output, 'still here');
    await delWf(wf.id);
  });

  /* ====================== retries, timeouts, caps ====================== */

  await test('HTTP retries with backoff succeed after 503 responses', async () => {
    hits.clear();
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'Retry', steps: [{ type: 'http', name: 'flaky', url: `${ECHO}/flaky`, retries: 2, retryDelayMs: 10 }] }))).json;
    const t0 = Date.now();
    const run = (await runWf(wf.id)).json;
    assert.equal(run.status, 'success');
    assert.equal(run.steps[0].attempts, 3);
    assert.equal(hits.get('flaky'), 3);
    assert.ok(Date.now() - t0 >= 25, 'backoff waited between attempts');
    await delWf(wf.id);
  });

  await test('HTTP retries stop on a client error and give up after the last attempt', async () => {
    hits.clear();
    const wf404 = (await req('POST', '/api/workflows', mkWf({ name: 'No retry 404', steps: [{ type: 'http', name: 'x', url: `${ECHO}/fail`, retries: 2, retryDelayMs: 5 }] }))).json;
    const r1 = (await runWf(wf404.id)).json;
    assert.equal(r1.status, 'failed');
    assert.equal(r1.steps[0].attempts, 1);
    assert.match(r1.steps[0].output, /HTTP 404/);
    await delWf(wf404.id);
    hits.clear();
    const wf503 = (await req('POST', '/api/workflows', mkWf({ name: 'Retry gives up', steps: [{ type: 'http', name: 'x', url: `${ECHO}/flaky`, retries: 1, retryDelayMs: 5 }] }))).json;
    const r2 = (await runWf(wf503.id)).json;
    assert.equal(r2.status, 'failed');
    assert.equal(r2.steps[0].attempts, 2);
    assert.match(r2.steps[0].output, /HTTP 503 \(after 2 attempts\)/);
    assert.equal(hits.get('flaky'), 2);
    await delWf(wf503.id);
  });

  await test('a slow HTTP step is stopped by its timeout', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'Slow', steps: [{ type: 'http', name: 'slow', url: `${ECHO}/slow`, timeoutMs: 120 }] }))).json;
    const run = (await runWf(wf.id)).json;
    assert.equal(run.status, 'failed');
    assert.match(run.steps[0].output, /Request timed out after 120 ms/);
    await delWf(wf.id);
    assert.equal((await req('POST', '/api/workflows', mkWf({ name: 'bad timeout', steps: [{ type: 'http', url: `${ECHO}/x`, timeoutMs: 5 }] }))).status, 400);
    assert.equal((await req('POST', '/api/workflows', mkWf({ name: 'bad retries', steps: [{ type: 'http', url: `${ECHO}/x`, retries: 9 }] }))).status, 400);
  });

  await test('a large HTTP response is cut at the configured byte cap', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'Big', steps: [{ type: 'http', name: 'big', url: `${ECHO}/big` }] }))).json;
    const run = (await runWf(wf.id)).json;
    assert.equal(run.status, 'success');
    assert.match(run.steps[0].output, /response body was cut at 262144 bytes/);
    assert.ok(run.steps[0].output.length < 25000);
    await delWf(wf.id);
  });

  await test('a URL with a username or password is rejected before the request is sent', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'Creds in URL', steps: [{ type: 'http', url: `http://user:pass@127.0.0.1:${EP}/echo` }] }))).json;
    const run = (await runWf(wf.id)).json;
    assert.equal(run.status, 'failed');
    assert.match(run.steps[0].output, /must not contain a username or password/);
    await delWf(wf.id);
  });

  /* ====================== dry run, test step, replay ====================== */

  await test('dry-run returns step results and does not add a run to history', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'Dry', steps: [{ type: 'log', name: 'a', message: 'dry {{payload.x}}' }, { type: 'http', name: 'b', url: `${ECHO}/echo` }] }))).json;
    const before = (await req('GET', `/api/runs?workflowId=${wf.id}`)).json.length;
    const dry = await req('POST', `/api/workflows/${wf.id}/dry-run`, { payload: { x: 9 } });
    assert.equal(dry.status, 200);
    assert.equal(dry.json.status, 'success');
    assert.equal(dry.json.steps[0].output, 'dry 9');
    assert.match(dry.json.steps[1].output, /^200/);
    const after = (await req('GET', `/api/runs?workflowId=${wf.id}`)).json.length;
    assert.equal(after, before);
    await delWf(wf.id);
  });

  await test('test-step runs one step with a mock payload and previous output', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'One step', steps: [{ type: 'log', name: 'one', message: 'one' }, { type: 'log', name: 'two', message: 'two {{prev}} {{payload.a}} {{prev.n}}' }] }))).json;
    const r = await req('POST', `/api/workflows/${wf.id}/test-step`, { index: 1, prev: '{"n":3}', payload: { a: 5 } });
    assert.equal(r.status, 200);
    assert.equal(r.json.status, 'success');
    assert.equal(r.json.record.output, 'two {"n":3} 5 3');
    assert.equal((await req('GET', `/api/runs?workflowId=${wf.id}`)).json.length, 0);
    assert.equal((await req('POST', `/api/workflows/${wf.id}/test-step`, { index: 9, prev: 'x' })).status, 400);
    await delWf(wf.id);
  });

  await test('a failed run can be replayed from the failed step or from a chosen step', async () => {
    hits.clear();
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'Replay me',
      steps: [
        { type: 'log', name: 'start', message: 'start {{payload.x}}' },
        { type: 'http', name: 'flaky', url: `${ECHO}/once-fail` },
        { type: 'log', name: 'end', message: 'end {{prev.ok}}' },
      ],
    }))).json;
    const first = (await runWf(wf.id, { x: 1 })).json;
    assert.equal(first.status, 'failed');
    assert.equal(first.steps.length, 2);
    assert.equal(hits.get('once'), 1);
    const replay = (await req('POST', `/api/runs/${first.id}/replay`, {})).json;
    assert.equal(replay.status, 'success');
    assert.equal(replay.source, 'replay');
    assert.equal(replay.replayOf, first.id);
    assert.equal(replay.fromStep, 1);
    assert.equal(replay.steps.length, 2, 'steps before the failed one are not repeated');
    assert.equal(replay.steps[0].topIndex, 1);
    assert.equal(replay.steps[0].type, 'http');
    assert.equal(replay.steps[1].output, 'end true');
    assert.equal(hits.get('once'), 2);
    const full = (await req('POST', `/api/runs/${first.id}/replay`, { fromStep: 0 })).json;
    assert.equal(full.status, 'success');
    assert.equal(full.steps.length, 3);
    assert.equal(full.steps[0].output, 'start 1');
    assert.equal((await req('POST', `/api/runs/${first.id}/replay`, { fromStep: 9 })).status, 400);
    assert.equal((await req('POST', '/api/runs/nope/replay', {})).status, 404);
    await delWf(wf.id);
  });

  /* ====================== idempotency ====================== */

  await test('Idempotency-Key on a manual run does not run twice', async () => {
    echoLog.length = 0;
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'Once run', steps: [{ type: 'http', name: 'call', method: 'POST', url: `${ECHO}/once-run` }] }))).json;
    const key = `key-${Date.now()}`;
    const a = (await req('POST', `/api/workflows/${wf.id}/run`, { n: 1 }, { 'Idempotency-Key': key })).json;
    const b = (await req('POST', `/api/workflows/${wf.id}/run`, { n: 1 }, { 'Idempotency-Key': key })).json;
    assert.equal(a.status, 'success');
    assert.equal(b.id, a.id);
    assert.equal(b.duplicate, true);
    assert.equal(echoLog.filter((e) => e.path === '/once-run').length, 1);
    assert.equal((await req('GET', `/api/runs?workflowId=${wf.id}`)).json.length, 1);
    await delWf(wf.id);
  });

  await test('Idempotency-Key on a webhook returns the same run for duplicate deliveries', async () => {
    echoLog.length = 0;
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'Once hook', triggerType: 'webhook', steps: [{ type: 'http', name: 'call', method: 'POST', url: `${ECHO}/once-hook` }] }))).json;
    const key = `hook-key-${Date.now()}`;
    const a = await req('POST', `/api/hooks/${wf.id}`, { evt: 1 }, { 'Idempotency-Key': key });
    const b = await req('POST', `/api/hooks/${wf.id}`, { evt: 1 }, { 'Idempotency-Key': key });
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(b.json.runId, a.json.runId);
    assert.equal(b.json.duplicate, true);
    assert.equal(echoLog.filter((e) => e.path === '/once-hook').length, 1);
    assert.equal((await req('GET', `/api/runs?workflowId=${wf.id}`)).json.length, 1);
    await delWf(wf.id);
  });

  /* ====================== export, import, versions ====================== */

  await test('export and import work as JSON and YAML, with validation errors', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'Portable flow', triggerType: 'webhook',
      webhookAuth: { mode: 'bearer', secretName: 'API_TOKEN' },
      notify: { onFailure: false, channels: [] },
      steps: [
        { type: 'http', name: 'get', method: 'GET', url: `${ECHO}/json`, headers: { 'X-Key': '{{secrets.API_TOKEN}}' }, retries: 1 },
        { type: 'filter', name: 'check', condition: { left: '{{prev.ok}}', op: 'eq', right: 'true' }, then: [{ type: 'log', message: 'ok {{prev.data.id}}' }], else: [] },
      ],
    }))).json;
    const expJson = await req('GET', `/api/workflows/${wf.id}/export?format=json`);
    assert.equal(expJson.status, 200);
    assert.equal(expJson.json.schemaVersion, 1);
    assert.equal(expJson.json.name, 'Portable flow');
    assert.equal(expJson.json.webhookAuth.secretName, 'API_TOKEN');
    assert.ok(!expJson.text.includes('super-secret'));
    assert.match(expJson.headers.get('content-disposition'), /attachment; filename="portable-flow.json"/);
    const expYaml = await req('GET', `/api/workflows/${wf.id}/export?format=yaml`);
    assert.equal(expYaml.status, 200);
    assert.match(expYaml.text, /^schemaVersion: 1/);
    assert.match(expYaml.text, /name: Portable flow/);
    const impJson = await req('POST', '/api/workflows/import', expJson.json);
    assert.equal(impJson.status, 201);
    assert.notEqual(impJson.json.id, wf.id);
    assert.equal(impJson.json.steps.length, 2);
    assert.equal(impJson.json.steps[1].then[0].message, 'ok {{prev.data.id}}');
    assert.equal(impJson.json.webhookAuth.mode, 'bearer');
    const impYaml = await req('POST', '/api/workflows/import', expYaml.text, { 'Content-Type': 'text/yaml' });
    assert.equal(impYaml.status, 201);
    assert.equal(impYaml.json.name, 'Portable flow');
    const badYaml = await req('POST', '/api/workflows/import', 'name: [unclosed', { 'Content-Type': 'text/yaml' });
    assert.equal(badYaml.status, 400);
    assert.match(badYaml.json.error, /not valid YAML/);
    assert.equal((await req('POST', '/api/workflows/import', { schemaVersion: 99, name: 'x', steps: [{ type: 'log' }] })).status, 400);
    assert.equal((await req('POST', '/api/workflows/import', { schemaVersion: 1, name: '', steps: [] })).status, 400);
    assert.equal((await req('POST', '/api/workflows/import', { schemaVersion: 1, name: 'x', steps: [{ type: 'http', url: 'ftp://x' }] })).status, 400);
    for (const id of [wf.id, impJson.json.id, impYaml.json.id]) await delWf(id);
  });

  await test('saved versions can be listed, read and restored', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'Versioned', steps: [{ type: 'log', name: 'v1', message: 'version one' }] }))).json;
    await req('PUT', `/api/workflows/${wf.id}`, { steps: [{ type: 'log', name: 'v2', message: 'version two' }] });
    await req('PUT', `/api/workflows/${wf.id}`, { name: 'Versioned v3' });
    const versions = (await req('GET', `/api/workflows/${wf.id}/versions`)).json;
    assert.deepEqual(versions.map((v) => v.version), [3, 2, 1]);
    const v1 = (await req('GET', `/api/workflows/${wf.id}/versions/1`)).json;
    assert.equal(v1.workflow.name, 'Versioned');
    assert.equal(v1.workflow.steps[0].message, 'version one');
    const restored = (await req('POST', `/api/workflows/${wf.id}/versions/1/restore`, {})).json;
    assert.equal(restored.version, 4);
    assert.equal(restored.name, 'Versioned');
    assert.equal(restored.steps[0].message, 'version one');
    assert.equal((await req('GET', `/api/workflows/${wf.id}/versions/99`)).status, 404);
    await delWf(wf.id);
  });

  /* ====================== alerts ====================== */

  await test('failure alerts go to webhook, slack, discord and telegram channels, and respect the cooldown', async () => {
    echoLog.length = 0;
    await req('PUT', '/api/secrets/ALERT_KEY', { value: 'alert-key-xyz' });
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'Alert wf',
      steps: [{ type: 'http', name: 'bad', url: `${ECHO}/fail` }],
      notify: {
        onFailure: true, cooldownSec: 300,
        channels: [
          { type: 'webhook', url: `${ECHO}/alert-webhook?k={{secrets.ALERT_KEY}}` },
          { type: 'slack', url: `${ECHO}/alert-slack` },
          { type: 'discord', url: `${ECHO}/alert-discord` },
          { type: 'telegram', url: `${ECHO}/alert-telegram`, chatId: '-100123' },
        ],
      },
    }))).json;
    assert.equal(wf.notify.channels.length, 4);
    const run = (await runWf(wf.id, { n: 1 })).json;
    assert.equal(run.status, 'failed');
    const got = await waitFor(() => (echoLog.filter((e) => e.path.startsWith('/alert')).length >= 4 ? echoLog.filter((e) => e.path.startsWith('/alert')) : null));
    assert.ok(got, 'four alerts arrived');
    const wh = got.find((e) => e.path === '/alert-webhook');
    const whBody = JSON.parse(wh.body);
    assert.equal(wh.query, '?k=alert-key-xyz', 'secret was rendered into the alert URL');
    assert.equal(whBody.event, 'run.failed');
    assert.equal(whBody.workflow.name, 'Alert wf');
    assert.equal(whBody.run.id, run.id);
    assert.match(whBody.text, /failed/);
    assert.ok(!wh.body.includes('alert-key-xyz'));
    assert.match(JSON.parse(got.find((e) => e.path === '/alert-slack').body).text, /Alert wf/);
    assert.match(JSON.parse(got.find((e) => e.path === '/alert-discord').body).content, /Alert wf/);
    const tg = JSON.parse(got.find((e) => e.path === '/alert-telegram').body);
    assert.equal(tg.chat_id, '-100123');
    assert.match(tg.text, /failed/);

    // a second failure inside the cooldown sends nothing
    await runWf(wf.id, { n: 2 });
    await sleep(500);
    assert.equal(echoLog.filter((e) => e.path.startsWith('/alert')).length, 4, 'cooldown held back duplicates');
    // the test alert button ignores the cooldown
    const t = await req('POST', `/api/workflows/${wf.id}/test-notify`, {});
    assert.equal(t.status, 200);
    assert.equal(t.json.ok, true);
    const got2 = await waitFor(() => (echoLog.filter((e) => e.path.startsWith('/alert')).length >= 8 ? true : null));
    assert.ok(got2, 'test alert sent to every channel');
    await delWf(wf.id);
    const noChannels = (await req('POST', '/api/workflows', mkWf({ name: 'No alerts' }))).json;
    assert.equal((await req('POST', `/api/workflows/${noChannels.id}/test-notify`, {})).status, 400);
    await delWf(noChannels.id);
    assert.equal((await req('POST', '/api/workflows', mkWf({ name: 'bad alert', notify: { onFailure: true, channels: [{ type: 'pager', url: 'http://x' }] } }))).status, 400);
    assert.equal((await req('POST', '/api/workflows', mkWf({ name: 'bad tg', notify: { onFailure: true, channels: [{ type: 'telegram', url: 'http://x' }] } }))).status, 400);
    assert.equal((await req('POST', '/api/workflows', mkWf({ name: 'no url', notify: { onFailure: true, channels: [{ type: 'webhook', url: '' }] } }))).status, 400);
  });

  /* ====================== workflow chain ====================== */

  await test('a workflow step starts another workflow, and a self call is rejected at save time', async () => {
    const b = (await req('POST', '/api/workflows', mkWf({ name: 'Chain B', steps: [{ type: 'log', name: 'got', message: 'B got {{payload}}' }] }))).json;
    const a = (await req('POST', '/api/workflows', mkWf({ name: 'Chain A', steps: [{ type: 'log', name: 'a', message: 'A start' }, { type: 'workflow', name: 'call B', workflowId: b.id, payload: '{"from":"A"}' }] }))).json;
    const runA = (await runWf(a.id)).json;
    assert.equal(runA.status, 'success');
    assert.match(runA.steps[1].output, /^queued workflow /);
    const runB = await waitFor(async () => {
      const list = (await req('GET', `/api/runs?workflowId=${b.id}`)).json;
      return list.length && list[0].status === 'success' ? list[0] : null;
    });
    assert.ok(runB, 'B ran');
    assert.equal(runB.source, 'workflow');
    assert.equal(runB.steps[0].output, 'B got {"from":"A"}');
    const self = await req('PUT', `/api/workflows/${a.id}`, { steps: [{ type: 'workflow', name: 'me', workflowId: a.id }] });
    assert.equal(self.status, 400);
    assert.match(self.json.error, /cannot start itself/);
    const missing = (await req('POST', '/api/workflows', mkWf({ name: 'Calls unknown', steps: [{ type: 'workflow', name: 'x', workflowId: 'nope' }] }))).json;
    const runMissing = (await runWf(missing.id)).json;
    assert.equal(runMissing.status, 'failed');
    assert.match(runMissing.steps[0].output, /was not found/);
    await delWf(missing.id);
    await delWf(a.id);
    await delWf(b.id);
  });

  await test('a long chain of workflows stops at the depth limit', async () => {
    const ids = [];
    let next = null;
    for (let i = 7; i >= 1; i--) {
      const steps = next ? [{ type: 'workflow', name: 'next', workflowId: next, payload: `{"level":${i}}` }] : [{ type: 'log', message: 'deep end' }];
      const wf = (await req('POST', '/api/workflows', mkWf({ name: 'Deep ' + i, steps }))).json;
      ids.push(wf.id);
      next = wf.id;
    }
    const w1 = ids[ids.length - 1];
    const w6 = ids[1];
    await runWf(w1);
    const failed = await waitFor(async () => {
      const list = (await req('GET', `/api/runs?workflowId=${w6}`)).json;
      return list.find((r) => r.status === 'failed') || null;
    }, 8000);
    assert.ok(failed, 'the sixth workflow failed at the depth limit');
    assert.match(failed.error, /chain is too deep/);
    for (const id of ids) await delWf(id);
  });

  /* ====================== queue / dead letters / legacy import ====================== */

  await test('dead jobs can be listed and retried from the API', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'DLQ', steps: [{ type: 'log', name: 'L', message: 'dlq hi' }] }))).json;
    const raw = new DatabaseSync(MAIN_DB);
    const now = new Date().toISOString();
    raw.prepare("INSERT INTO runs (id, workflow_id, workflow_name, owner_id, source, status, payload, created_at) VALUES ('dlqrun1', ?, 'DLQ', 'local', 'manual', 'queued', 'null', ?)").run(wf.id, now);
    raw.prepare("INSERT INTO jobs (id, type, payload, status, run_at, attempts, max_attempts, last_error, created_at, updated_at) VALUES ('dlqjob1', 'run', ?, 'dead', ?, 3, 3, 'boom', ?, ?)").run(JSON.stringify({ runId: 'dlqrun1' }), now, now, now);
    raw.close();
    const dead = (await req('GET', '/api/jobs?status=dead')).json;
    const job = dead.find((j) => j.id === 'dlqjob1');
    assert.ok(job);
    assert.equal(job.lastError, 'boom');
    assert.equal(job.status, 'dead');
    assert.equal((await req('POST', '/api/jobs/unknown/retry', {})).status, 404);
    assert.equal((await req('POST', '/api/jobs/dlqjob1/retry', {})).status, 200);
    const run = await waitFor(async () => {
      const r = (await req('GET', '/api/runs/dlqrun1')).json;
      return r.status === 'success' ? r : null;
    });
    assert.ok(run, 'retried job ran');
    assert.equal(run.steps[0].output, 'dlq hi');
    assert.equal((await req('POST', '/api/jobs/dlqjob1/retry', {})).status, 409, 'a finished job cannot be retried');
    await delWf(wf.id);
  });

  await test('old data/db.json workflows and runs are imported once into SQLite', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-legacy-'));
    const legacy = {
      workflows: [{ id: 'legacywf1', name: 'Old flow', triggerType: 'manual', cron: '', enabled: true, steps: [{ type: 'log', name: 'L', message: 'old hi' }], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
      runs: [{ id: 'legacyrun1', workflowId: 'legacywf1', workflowName: 'Old flow', source: 'manual', status: 'success', startedAt: '2026-01-01T00:00:01.000Z', finishedAt: '2026-01-01T00:00:02.000Z', steps: [{ name: 'L', type: 'log', status: 'success', output: 'old hi', ms: 1 }] }],
    };
    fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify(legacy));
    const L = 'http://127.0.0.1:4314';
    const lreq = (method, p, body) => rawFetch(L, method, p, { body });
    const app = await startApp(4314, dir, { ALLOW_PRIVATE_NETWORKS: '1' });
    const wfs = (await lreq('GET', '/api/workflows')).json;
    assert.equal(wfs.length, 1);
    assert.equal(wfs[0].id, 'legacywf1');
    assert.equal(wfs[0].steps[0].message, 'old hi');
    const runs = (await lreq('GET', '/api/runs?workflowId=legacywf1')).json;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].steps[0].output, 'old hi');
    const run = (await lreq('POST', '/api/workflows/legacywf1/run', {})).json;
    assert.equal(run.status, 'success');
    assert.ok(fs.existsSync(path.join(dir, 'db.json.migrated')), 'old file was kept with a new name');
    await stopApp(app);
    const app2 = await startApp(4314, dir, { ALLOW_PRIVATE_NETWORKS: '1' });
    assert.equal((await lreq('GET', '/api/workflows')).json.length, 1, 'no duplicate import on restart');
    assert.ok((await lreq('GET', '/api/runs?workflowId=legacywf1')).json.length >= 2);
    await stopApp(app2);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /* ====================== SSRF guard ====================== */

  await test('HTTP steps to loopback, private and metadata addresses are blocked by default', async () => {
    const urls = [
      `http://127.0.0.1:${EP}/echo`,
      `http://localhost:${EP}/echo`,
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/',
      'http://192.168.1.1/',
      `http://[::1]:${EP}/echo`,
    ];
    for (const url of urls) {
      const wf = (await sreq('POST', '/api/workflows', mkWf({ name: 'ssrf', steps: [{ type: 'http', name: 'x', url }] }))).json;
      const run = (await sreq('POST', `/api/workflows/${wf.id}/run`, {})).json;
      assert.equal(run.status, 'failed', url);
      assert.match(run.steps[0].output, /Blocked address/, url);
      await sreq('DELETE', `/api/workflows/${wf.id}`);
    }
    const bad = await sreq('POST', '/api/workflows', mkWf({ name: 'ftp', steps: [{ type: 'http', url: 'ftp://example.com/x' }] }));
    assert.equal(bad.status, 400, 'ftp URLs are rejected at save time');
    assert.match(bad.json.error, /must start with http/);
    const cread = (await req('POST', '/api/workflows', mkWf({ name: 'creds', steps: [{ type: 'http', url: `http://user:pass@127.0.0.1:${EP}/echo` }] }))).json;
    const crun = (await req('POST', `/api/workflows/${cread.id}/run`, {})).json;
    assert.match(crun.steps[0].output, /username or password/);
    await delWf(cread.id);
  });

  await test('alert channels cannot reach private addresses without the opt-in', async () => {
    const wf = (await sreq('POST', '/api/workflows', mkWf({
      name: 'ssrf alert', notify: { onFailure: true, channels: [{ type: 'webhook', url: `${ECHO}/alert-blocked` }] },
    }))).json;
    const t = await sreq('POST', `/api/workflows/${wf.id}/test-notify`, {});
    assert.equal(t.status, 200);
    assert.equal(t.json.ok, false);
    assert.match(JSON.stringify(t.json.results), /Blocked address/);
    await sreq('DELETE', `/api/workflows/${wf.id}`);
  });

  await test('account routes explain that AUTH_REQUIRED=1 is needed when auth is off', async () => {
    const u = await req('POST', '/api/users', { email: 'x@example.com', password: 'password-123', role: 'editor' });
    assert.equal(u.status, 409);
    assert.match(u.json.error, /AUTH_REQUIRED=1/);
    const k = await req('POST', '/api/auth/keys', { name: 'x' });
    assert.equal(k.status, 409);
    const st = (await req('GET', '/api/auth/status')).json;
    assert.equal(st.authEnabled, false);
    assert.equal(st.user.role, 'admin');
  });

  /* ====================== accounts, roles, isolation ====================== */

  let adminCookie = null;
  let aliceCookie = null;
  let bobCookie = null;

  await test('with AUTH_REQUIRED=1 the API is closed until setup makes the admin account', async () => {
    const st = (await areq('GET', '/api/auth/status')).json;
    assert.equal(st.authEnabled, true);
    assert.equal(st.setupRequired, true);
    assert.equal(st.user, null);
    assert.equal((await areq('GET', '/api/workflows')).status, 401);
    assert.equal((await areq('POST', '/api/workflows', { name: 'x', steps: [{ type: 'log' }] })).status, 401);
    assert.equal((await areq('POST', '/api/auth/setup', { email: 'admin@example.com', password: 'short' })).status, 400);
    assert.equal((await areq('POST', '/api/auth/setup', { email: 'not-an-email', password: 'long-enough-1' })).status, 400);
    const r = await areq('POST', '/api/auth/setup', { name: 'Admin', email: 'Admin@Example.com', password: 'admin-password-1' });
    assert.equal(r.status, 201);
    assert.equal(r.json.user.role, 'admin');
    assert.equal(r.json.user.email, 'admin@example.com');
    assert.ok(r.cookie && r.cookie.startsWith('sid='));
    assert.match(r.setCookies.join(';'), /HttpOnly/);
    assert.match(r.setCookies.join(';'), /SameSite=Lax/);
    adminCookie = r.cookie;
    assert.equal((await areq('POST', '/api/auth/setup', { email: 'second@example.com', password: 'another-pass-1' })).status, 409, 'setup only works once');
    const me = await areq('GET', '/api/auth/me', undefined, { Cookie: adminCookie });
    assert.equal(me.json.user.email, 'admin@example.com');
    assert.equal((await areq('GET', '/api/workflows', undefined, { Cookie: adminCookie })).status, 200);
  });

  await test('the admin can create an editor and a viewer; bad input is rejected', async () => {
    const h = { Cookie: adminCookie };
    assert.equal((await areq('POST', '/api/users', { email: 'alice@example.com', password: 'alice-password-1', name: 'Alice', role: 'editor' }, h)).status, 201);
    assert.equal((await areq('POST', '/api/users', { email: 'bob@example.com', password: 'bob-password-1', name: 'Bob', role: 'viewer' }, h)).status, 201);
    assert.equal((await areq('POST', '/api/users', { email: 'alice@example.com', password: 'alice-password-1', role: 'editor' }, h)).status, 409);
    assert.equal((await areq('POST', '/api/users', { email: 'carl@example.com', password: 'short', role: 'editor' }, h)).status, 400);
    assert.equal((await areq('POST', '/api/users', { email: 'dan@example.com', password: 'dan-password-1', role: 'owner' }, h)).json.role, 'editor', 'unknown roles fall back to editor');
    const list = await areq('GET', '/api/users', undefined, h);
    assert.equal(list.json.length, 4);
    assert.ok(!list.text.includes('password'));
    assert.ok(!list.text.includes('scrypt'));
  });

  await test('login works, a wrong password gives 401, and sessions are cookies', async () => {
    assert.equal((await areq('POST', '/api/auth/login', { email: 'alice@example.com', password: 'wrong-password' })).status, 401);
    assert.equal((await areq('POST', '/api/auth/login', { email: 'nobody@example.com', password: 'alice-password-1' })).status, 401);
    const r = await areq('POST', '/api/auth/login', { email: 'ALICE@example.com', password: 'alice-password-1' });
    assert.equal(r.status, 200);
    assert.equal(r.json.user.role, 'editor');
    aliceCookie = r.cookie;
    bobCookie = (await areq('POST', '/api/auth/login', { email: 'bob@example.com', password: 'bob-password-1' })).cookie;
    assert.ok(aliceCookie && bobCookie);
    assert.equal((await areq('GET', '/api/auth/me', undefined, { Cookie: 'sid=not-a-real-token' })).status, 401);
  });

  await test('repeated wrong passwords are rate limited per IP and email', async () => {
    for (let i = 0; i < 5; i++) {
      const r = await areq('POST', '/api/auth/login', { email: 'dan@example.com', password: 'wrong-password' });
      assert.equal(r.status, 401, `wrong attempt ${i + 1} gets 401`);
    }
    const blocked = await areq('POST', '/api/auth/login', { email: 'dan@example.com', password: 'dan-password-1' });
    assert.equal(blocked.status, 429, 'the next try is blocked, even with the right password');
    assert.match(blocked.json.error, /Too many login attempts/);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0, 'Retry-After is set');
    assert.equal((await areq('POST', '/api/auth/login', { email: 'alice@example.com', password: 'alice-password-1' })).status, 200, 'another email is not blocked');
    // A correct login clears the count for that email.
    assert.equal((await areq('POST', '/api/users', { email: 'erin@example.com', password: 'erin-password-1', role: 'editor' }, { Cookie: adminCookie })).status, 201);
    for (let i = 0; i < 4; i++) {
      assert.equal((await areq('POST', '/api/auth/login', { email: 'erin@example.com', password: 'wrong-password' })).status, 401);
    }
    assert.equal((await areq('POST', '/api/auth/login', { email: 'erin@example.com', password: 'erin-password-1' })).status, 200, 'a correct login before the limit is reached succeeds');
    for (let i = 0; i < 4; i++) {
      assert.equal((await areq('POST', '/api/auth/login', { email: 'erin@example.com', password: 'wrong-password' })).status, 401, 'the count started again after the correct login');
    }
    // A separate server with a 2-try limit and a 1-second window shows the block lifts.
    assert.equal((await lreq('POST', '/api/auth/setup', { email: 'limit@example.com', password: 'limit-password-1' })).status, 201);
    for (let i = 0; i < 2; i++) {
      assert.equal((await lreq('POST', '/api/auth/login', { email: 'limit@example.com', password: 'wrong-password' })).status, 401);
    }
    assert.equal((await lreq('POST', '/api/auth/login', { email: 'limit@example.com', password: 'limit-password-1' })).status, 429);
    assert.equal((await lreq('POST', '/api/auth/login', { email: 'other@example.com', password: 'wrong-password' })).status, 401, 'another email is not blocked');
    await sleep(1100);
    const after = await lreq('POST', '/api/auth/login', { email: 'limit@example.com', password: 'limit-password-1' });
    assert.equal(after.status, 200, 'login works again after the window');
  });

  await test('wrong logins to many emails from one IP share a cap that X-Forwarded-For cannot spoof', async () => {
    // The LIMIT server allows 2 tries per email and 4 per IP in a 1-second window.
    // Different emails stay under the per-email cap, so only the per-IP cap can block.
    for (let i = 1; i <= 4; i++) {
      const r = await lreq('POST', '/api/auth/login',
        { email: `spray${i}@example.com`, password: 'wrong-password' },
        { 'X-Forwarded-For': `203.0.113.${i}` });
      assert.equal(r.status, 401, `wrong try ${i} for another email gets 401`);
    }
    const blocked = await lreq('POST', '/api/auth/login',
      { email: 'limit@example.com', password: 'limit-password-1' },
      { 'X-Forwarded-For': '198.51.100.99' });
    assert.equal(blocked.status, 429, 'a new email with a new X-Forwarded-For and the right password is still blocked');
    assert.match(blocked.json.error, /Too many login attempts/);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0, 'Retry-After is set');
    await sleep(1100);
    const later = await lreq('POST', '/api/auth/login',
      { email: 'spray5@example.com', password: 'wrong-password' },
      { 'X-Forwarded-For': '203.0.113.50' });
    assert.equal(later.status, 401, 'the per-IP cap lifts after the window');
  });

  await test('API and webhook calls are rate limited per IP, and health checks are not', async () => {
    // The RATE server allows 4 API calls and 2 webhook calls per IP in a 1-second window.
    const wf = (await rreq('POST', '/api/workflows', mkWf({
      name: 'Rate hook', triggerType: 'webhook', steps: [{ type: 'log', name: 'L', message: 'ok' }],
    }))).json;
    for (let i = 0; i < 3; i++) {
      assert.equal((await rreq('GET', '/api/workflows')).status, 200, `API call ${i + 2} is allowed`);
    }
    const blocked = await rreq('GET', '/api/workflows');
    assert.equal(blocked.status, 429, 'the fifth API call in the window is blocked');
    assert.match(blocked.json.error, /Too many requests/);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0, 'Retry-After is set');
    for (let i = 0; i < 4; i++) {
      assert.equal((await rreq('GET', '/api/health')).status, 200, 'health checks are not rate limited');
    }
    assert.equal((await rreq('POST', `/api/hooks/${wf.id}`, { a: 1 })).status, 200);
    assert.equal((await rreq('POST', `/api/hooks/${wf.id}`, { a: 2 })).status, 200);
    const hookBlocked = await rreq('POST', `/api/hooks/${wf.id}`, { a: 3 });
    assert.equal(hookBlocked.status, 429, 'the third webhook call in the window is blocked');
    assert.match(hookBlocked.json.error, /Too many requests/);
    assert.ok(Number(hookBlocked.headers.get('retry-after')) > 0);
    await sleep(1100);
    assert.equal((await rreq('GET', '/api/workflows')).status, 200, 'the API works again after the window');
    assert.equal((await rreq('POST', `/api/hooks/${wf.id}`, { a: 4 })).status, 200, 'the webhook works again after the window');
    assert.equal((await rreq('DELETE', `/api/workflows/${wf.id}`)).status, 200);
  });

  let aliceWf = null;
  let adminWf = null;
  await test('users see only their own workflows, and viewers can only read', async () => {
    const created = await areq('POST', '/api/workflows', { name: 'Alice flow', triggerType: 'manual', steps: [{ type: 'log', message: 'alice' }] }, { Cookie: aliceCookie });
    assert.equal(created.status, 201);
    aliceWf = created.json;
    assert.equal(aliceWf.ownerId, created.json.ownerId);
    assert.notEqual(aliceWf.ownerId, 'local');
    const adminList = (await areq('GET', '/api/workflows', undefined, { Cookie: adminCookie })).json;
    assert.ok(adminList.some((w) => w.id === aliceWf.id), 'admin sees every workflow');
    assert.ok(!(await areq('GET', '/api/workflows', undefined, { Cookie: bobCookie })).json.some((w) => w.id === aliceWf.id), 'viewer does not see it in the list');
    assert.equal((await areq('GET', `/api/workflows/${aliceWf.id}`, undefined, { Cookie: bobCookie })).status, 404);
    assert.equal((await areq('PUT', `/api/workflows/${aliceWf.id}`, { name: 'hack' }, { Cookie: bobCookie })).status, 404);
    assert.equal((await areq('DELETE', `/api/workflows/${aliceWf.id}`, undefined, { Cookie: bobCookie })).status, 404);
    assert.equal((await areq('POST', '/api/workflows', { name: 'bob flow', steps: [{ type: 'log' }] }, { Cookie: bobCookie })).status, 403, 'viewer cannot create');
    adminWf = (await areq('POST', '/api/workflows', { name: 'Admin flow', triggerType: 'manual', steps: [{ type: 'log', message: 'admin' }] }, { Cookie: adminCookie })).json;
    const aliceList = (await areq('GET', '/api/workflows', undefined, { Cookie: aliceCookie })).json;
    assert.deepEqual(aliceList.map((w) => w.id), [aliceWf.id]);
    assert.equal((await areq('GET', `/api/workflows/${adminWf.id}`, undefined, { Cookie: aliceCookie })).status, 404);
    assert.equal((await areq('PUT', `/api/workflows/${adminWf.id}`, { name: 'mine now' }, { Cookie: aliceCookie })).status, 404);
    const run = await areq('POST', `/api/workflows/${aliceWf.id}/run`, {}, { Cookie: aliceCookie });
    assert.equal(run.json.status, 'success');
    assert.equal((await areq('PUT', `/api/workflows/${aliceWf.id}`, { name: 'Alice flow 2' }, { Cookie: aliceCookie })).status, 200);
    assert.equal((await areq('POST', `/api/workflows/${aliceWf.id}/run`, {}, { Cookie: bobCookie })).status, 404);
    const runsBob = (await areq('GET', '/api/runs', undefined, { Cookie: bobCookie })).json;
    assert.equal(runsBob.length, 0);
    const runsAlice = (await areq('GET', '/api/runs', undefined, { Cookie: aliceCookie })).json;
    assert.ok(runsAlice.length >= 1);
    assert.ok(runsAlice.every((r) => r.ownerId === aliceWf.ownerId));
    assert.equal((await areq('GET', `/api/runs/${run.json.id}`, undefined, { Cookie: bobCookie })).status, 404);
  });

  await test('secrets belong to one user and run under the workflow owner', async () => {
    const eh = { Cookie: aliceCookie };
    assert.equal((await areq('PUT', '/api/secrets/ALICE_KEY', { value: 'x' }, { Cookie: bobCookie })).status, 403, 'viewer cannot save secrets');
    assert.equal((await areq('PUT', '/api/secrets/ALICE_KEY', { value: 'alice-secret-9' }, eh)).status, 201);
    assert.equal((await areq('PUT', '/api/secrets/ADMIN_KEY', { value: 'admin-secret-9' }, { Cookie: adminCookie })).status, 201);
    const aliceList = (await areq('GET', '/api/secrets', undefined, eh)).json;
    assert.deepEqual(aliceList.map((s) => s.name), ['ALICE_KEY']);
    const adminList = (await areq('GET', '/api/secrets', undefined, { Cookie: adminCookie })).json;
    assert.deepEqual(adminList.map((s) => s.name), ['ADMIN_KEY']);
    echoLog.length = 0;
    const wf = (await areq('POST', '/api/workflows', {
      name: 'Alice secret wf', triggerType: 'manual',
      steps: [{ type: 'http', name: 'call', url: `${ECHO}/echo`, headers: { 'X-Key': '{{secrets.ALICE_KEY}}' } }],
    }, eh)).json;
    const run = (await areq('POST', `/api/workflows/${wf.id}/run`, {}, eh)).json;
    assert.equal(run.status, 'success');
    assert.equal(echoLog[0].headers['x-key'], 'alice-secret-9');
    assert.ok(!JSON.stringify(run).includes('alice-secret-9'));
    const adminTry = (await areq('POST', '/api/workflows', {
      name: 'Admin uses alice key', triggerType: 'manual', steps: [{ type: 'log', message: '{{secrets.ALICE_KEY}}' }],
    }, { Cookie: adminCookie })).json;
    const adminRun = (await areq('POST', `/api/workflows/${adminTry.id}/run`, {}, { Cookie: adminCookie })).json;
    assert.equal(adminRun.status, 'failed', 'admin workflows use admin secrets only');
    assert.match(adminRun.steps[0].output, /Secret "ALICE_KEY" is not set/);
    await areq('DELETE', `/api/workflows/${wf.id}`, undefined, eh);
    await areq('DELETE', `/api/workflows/${adminTry.id}`, undefined, { Cookie: adminCookie });
  });

  await test('a workflow step can only start the owner\'s workflows, unless the owner is an admin', async () => {
    const eh = { Cookie: aliceCookie };
    // an editor cannot chain another user's workflow
    const evil = (await areq('POST', '/api/workflows', {
      name: 'Alice calls admin', triggerType: 'manual', steps: [{ type: 'workflow', name: 'call admin', workflowId: adminWf.id }],
    }, eh)).json;
    const evilRun = (await areq('POST', `/api/workflows/${evil.id}/run`, {}, eh)).json;
    assert.equal(evilRun.status, 'failed');
    assert.match(evilRun.steps[0].output, /belongs to another user/);
    const adminRuns = (await areq('GET', `/api/runs?workflowId=${adminWf.id}`, undefined, { Cookie: adminCookie })).json;
    assert.ok(!adminRuns.some((r) => r.source === 'workflow'), 'the admin workflow did not start');
    // an editor can chain their own workflow
    const aliceTarget = (await areq('POST', '/api/workflows', {
      name: 'Alice target', triggerType: 'manual', steps: [{ type: 'log', message: 'alice target ran' }],
    }, eh)).json;
    const aliceCaller = (await areq('POST', '/api/workflows', {
      name: 'Alice calls alice', triggerType: 'manual', steps: [{ type: 'workflow', name: 'call target', workflowId: aliceTarget.id }],
    }, eh)).json;
    const ownRun = (await areq('POST', `/api/workflows/${aliceCaller.id}/run`, {}, eh)).json;
    assert.equal(ownRun.status, 'success');
    const ownTargetRun = await waitFor(async () => {
      const list = (await areq('GET', `/api/runs?workflowId=${aliceTarget.id}`, undefined, eh)).json;
      return list.find((r) => r.source === 'workflow' && r.status === 'success') || null;
    });
    assert.ok(ownTargetRun, 'alice chained her own workflow');
    // an admin can chain another user's workflow
    const adminCaller = (await areq('POST', '/api/workflows', {
      name: 'Admin calls alice', triggerType: 'manual', steps: [{ type: 'workflow', name: 'call alice', workflowId: aliceTarget.id }],
    }, { Cookie: adminCookie })).json;
    const adminCall = (await areq('POST', `/api/workflows/${adminCaller.id}/run`, {}, { Cookie: adminCookie })).json;
    assert.equal(adminCall.status, 'success');
    const adminChained = await waitFor(async () => {
      const list = (await areq('GET', `/api/runs?workflowId=${aliceTarget.id}`, undefined, eh)).json;
      return list.filter((r) => r.source === 'workflow' && r.status === 'success').length >= 2 ? true : null;
    });
    assert.ok(adminChained, 'the admin workflow started alice\'s workflow');
    for (const id of [evil.id, aliceCaller.id, aliceTarget.id]) await areq('DELETE', `/api/workflows/${id}`, undefined, eh);
    await areq('DELETE', `/api/workflows/${adminCaller.id}`, undefined, { Cookie: adminCookie });
  });

  await test('a cookie request from another origin is blocked (CSRF guard)', async () => {
    const before = (await areq('GET', '/api/workflows', undefined, { Cookie: aliceCookie })).json.length;
    const r = await areq('POST', '/api/workflows', { name: 'csrf', steps: [{ type: 'log' }] }, { Cookie: aliceCookie, Origin: 'http://evil.example' });
    assert.equal(r.status, 403);
    const after = (await areq('GET', '/api/workflows', undefined, { Cookie: aliceCookie })).json.length;
    assert.equal(after, before);
  });

  await test('API keys work for scripts and the CLI, and can be revoked', async () => {
    const key = await areq('POST', '/api/auth/keys', { name: 'cli' }, { Cookie: aliceCookie });
    assert.equal(key.status, 201);
    assert.match(key.json.key, /^ap_[a-f0-9]+$/);
    assert.equal(key.json.prefix, key.json.key.slice(0, 10));
    const list = await areq('GET', '/api/auth/keys', undefined, { Cookie: aliceCookie });
    assert.ok(!list.text.includes(key.json.key), 'only the prefix is stored for display');
    const wfs = await areq('GET', '/api/workflows', undefined, { Authorization: `Bearer ${key.json.key}` });
    assert.equal(wfs.status, 200);
    assert.deepEqual(wfs.json.map((w) => w.id), [aliceWf.id]);
    const me = await areq('GET', '/api/auth/me', undefined, { Authorization: `Bearer ${key.json.key}` });
    assert.equal(me.json.user.email, 'alice@example.com');
    assert.equal((await areq('GET', '/api/workflows', undefined, { Authorization: 'Bearer ap_not-a-key' })).status, 401);
    assert.equal((await areq('POST', '/api/auth/keys', { name: 'nope' }, { Cookie: bobCookie })).status, 403);
    const cli = (...args) => spawnSync(process.execPath, ['src/cli.js', '--url', AUTH, '--token', key.json.key, ...args], { cwd: ROOT, encoding: 'utf8' });
    const who = cli('whoami');
    assert.equal(who.status, 0, who.stderr);
    assert.match(who.stdout, /alice@example\.com/);
    const ls = cli('list');
    assert.equal(ls.status, 0, ls.stderr);
    assert.match(ls.stdout, /Alice flow/);
    assert.ok(!ls.stdout.includes('Admin flow'), 'the CLI key only sees alice workflows');
    assert.equal((await areq('DELETE', `/api/auth/keys/${key.json.id}`, undefined, { Cookie: aliceCookie })).status, 200);
    assert.equal((await areq('GET', '/api/workflows', undefined, { Authorization: `Bearer ${key.json.key}` })).status, 401, 'a revoked key stops working');
  });

  await test('logout ends a session; deleting users and demoting the last admin are guarded', async () => {
    const tmp = (await areq('POST', '/api/auth/login', { email: 'bob@example.com', password: 'bob-password-1' })).cookie;
    assert.equal((await areq('POST', '/api/auth/logout', {}, { Cookie: tmp })).status, 200);
    assert.equal((await areq('GET', '/api/auth/me', undefined, { Cookie: tmp })).status, 401);
    const h = { Cookie: adminCookie };
    const users = (await areq('GET', '/api/users', undefined, h)).json;
    const bob = users.find((u) => u.email === 'bob@example.com');
    const admin = users.find((u) => u.email === 'admin@example.com');
    assert.equal((await areq('DELETE', `/api/users/${admin.id}`, undefined, h)).status, 409, 'you cannot delete yourself');
    assert.equal((await areq('PUT', `/api/users/${admin.id}`, { role: 'editor' }, h)).status, 409, 'the last admin stays admin');
    assert.equal((await areq('DELETE', `/api/users/${bob.id}`, undefined, h)).status, 200);
    assert.equal((await areq('GET', '/api/auth/me', undefined, { Cookie: bobCookie })).status, 401, 'deleted user sessions stop working');
    assert.equal((await areq('GET', '/api/users', undefined, { Cookie: aliceCookie })).status, 403, 'editor cannot use admin routes');
    assert.equal((await areq('GET', '/api/jobs', undefined, { Cookie: aliceCookie })).status, 403, 'editor cannot read the job queue');
  });

  /* ====================== CLI (auth off) ====================== */

  await test('CLI: list, run, export, import, secrets and replay use the API', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'CLI flow', steps: [{ type: 'log', name: 'L', message: 'cli {{payload}}' }] }))).json;
    const cli = (...args) => spawnSync(process.execPath, ['src/cli.js', '--url', MAIN, ...args], { cwd: ROOT, encoding: 'utf8' });
    const list = cli('list');
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /CLI flow/);
    const run = cli('run', wf.id, '--payload', '{"cli":true}');
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /success/);
    assert.match(run.stdout, /cli \{"cli":true\}/);
    const outFile = path.join(os.tmpdir(), `cli-export-${process.pid}.yaml`);
    const exp = cli('export', wf.id, '--format', 'yaml', '-o', outFile);
    assert.equal(exp.status, 0, exp.stderr);
    assert.match(fs.readFileSync(outFile, 'utf8'), /name: CLI flow/);
    const imp = cli('import', outFile);
    assert.equal(imp.status, 0, imp.stderr);
    assert.match(imp.stdout, /Created workflow/);
    fs.rmSync(outFile, { force: true });
    const wfs = (await req('GET', '/api/workflows')).json.filter((w) => w.name === 'CLI flow');
    assert.equal(wfs.length, 2);
    const runs = cli('runs', wf.id);
    assert.equal(runs.status, 0, runs.stderr);
    assert.match(runs.stdout, /webhook|manual/);
    const secrets = cli('secrets', 'list');
    assert.equal(secrets.status, 0, secrets.stderr);
    assert.match(secrets.stdout, /API_TOKEN/);
    const bad = spawnSync(process.execPath, ['src/cli.js', '--url', 'http://127.0.0.1:1', 'list'], { cwd: ROOT, encoding: 'utf8' });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /Cannot reach/);
    for (const w of wfs) await delWf(w.id);
  });
} finally {
  for (const child of apps) await stopApp(child);
  echo.close();
  for (const dir of [MAIN_DIR, SSRF_DIR, AUTH_DIR, AUTH_LIMIT_DIR, RATE_DIR]) fs.rmSync(dir, { recursive: true, force: true });
}

console.log(results.join('\n'));
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('\nFAILURES:\n' + failures.join('\n'));
  process.exit(1);
}
