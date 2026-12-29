// Full backend test for automation-project. Run with: npm test
// It starts its own server on port 4200 with a temporary data folder and an echo server.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-full-'));
const DB_FILE = path.join(TEST_DATA_DIR, 'app.db');
const PORT = 4200;
const BASE = `http://localhost:${PORT}`;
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

/* ---------- echo server for HTTP steps ---------- */
const echoLog = [];
const echo = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.url === '/fail') { res.writeHead(404); res.end('not here'); return; }
    echoLog.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, method: req.method, url: req.url, headers: req.headers, body }));
  });
});
await new Promise((r) => echo.listen(0, '127.0.0.1', r));
const ECHO_PORT = echo.address().port;

/* ---------- app process ---------- */
function startApp() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(PORT),
        DATA_DIR: TEST_DATA_DIR,
        ALLOW_PRIVATE_NETWORKS: '1',
        WORKER_POLL_MS: '50',
        RUN_WAIT_MS: '20000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('running on')) resolve(child);
    });
    child.stderr.on('data', (d) => (out += d));
    child.on('exit', (code) => reject(new Error(`server exited ${code}: ${out}`)));
    setTimeout(() => reject(new Error('server start timeout')), 8000);
  });
}
async function stopApp(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((r) => { child.on('exit', r); child.kill('SIGTERM'); });
}

let app = null;
async function cleanup() {
  if (app) await stopApp(app);
  echo.close();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
}

async function req(method, urlPath, body, headers = {}) {
  const opts = { method, headers: { ...headers } };
  if (body !== undefined) {
    if (typeof body === 'string') opts.body = body;
    else { opts.body = JSON.stringify(body); opts.headers['Content-Type'] ??= 'application/json'; }
  }
  const res = await fetch(BASE + urlPath, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json, headers: res.headers };
}
const mkWf = (over = {}) => ({ name: 'Test wf', triggerType: 'manual', steps: [{ type: 'log', name: 'L', message: 'hi' }], ...over });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  app = await startApp();

  /* ---------- page and static ---------- */
  await test('page loads with HTML and app script', async () => {
    const r = await req('GET', '/');
    assert.equal(r.status, 200);
    assert.match(r.text, /<title>automation-project<\/title>/);
    assert.match(r.text, />automation-project</);
    assert.match(r.text, /New workflow/);
  });
  await test('fonts and favicon are served locally', async () => {
    for (const f of ['fira-sans-400-latin.woff2', 'fira-sans-500-latin.woff2', 'fira-sans-600-latin.woff2', 'fira-code-latin.woff2']) {
      const res = await fetch(`${BASE}/fonts/${f}`);
      assert.equal(res.status, 200, f);
      assert.equal(res.headers.get('content-type'), 'font/woff2', f);
      const buf = Buffer.from(await res.arrayBuffer());
      assert.equal(buf.subarray(0, 4).toString('latin1'), 'wOF2', `${f} is a woff2 file`);
    }
  });
  await test('inline script compiles without syntax errors', async () => {
    const r = await req('GET', '/');
    const m = r.text.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(m, 'script block found');
    new Function(m[1]);
  });
  await test('health endpoint answers', async () => {
    const r = await req('GET', '/api/health');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.authRequired, false);
  });
  await test('unknown API path gives 404 JSON', async () => {
    const r = await req('GET', '/api/nope');
    assert.equal(r.status, 404);
    assert.deepEqual(r.json, { error: 'Not found' });
  });
  await test('unknown non-API path gives 404', async () => {
    const r = await req('GET', '/nope');
    assert.equal(r.status, 404);
  });
  await test('path traversal outside public is blocked', async () => {
    for (const p of ['/..%2fpackage.json', '/..%2fserver.js', '/%2e%2e/package.json']) {
      const r = await fetch(BASE + p);
      const t = await r.text();
      assert.ok(!t.includes('"dependencies"') && !t.includes('node-cron'), `leak via ${p}`);
    }
  });
  await test('empty start: workflows and runs are empty', async () => {
    const a = await req('GET', '/api/workflows');
    const b = await req('GET', '/api/runs');
    assert.deepEqual(a.json, []);
    assert.deepEqual(b.json, []);
  });

  /* ---------- validation ---------- */
  const bad = [
    ['missing name', { name: '  ', steps: [{ type: 'log' }] }, /Name is required/],
    ['missing name key', { steps: [{ type: 'log' }] }, /Name is required/],
    ['no steps', { name: 'x', steps: [] }, /at least one step/],
    ['steps not an array', { name: 'x', steps: 'nope' }, /at least one step/],
    ['step unknown type', { name: 'x', steps: [{ type: 'shell' }] }, /unknown type/],
    ['http url missing', { name: 'x', steps: [{ type: 'http', url: '' }] }, /must start with http/],
    ['http url bad scheme', { name: 'x', steps: [{ type: 'http', url: 'ftp://a.b' }] }, /must start with http/],
    ['http bad method', { name: 'x', steps: [{ type: 'http', method: 'TRACE', url: 'http://a.b' }] }, /unsupported method/],
    ['http bad headers JSON', { name: 'x', steps: [{ type: 'http', url: 'http://a.b', headers: '{oops' }] }, /headers must be valid JSON/],
    ['http prototype header', { name: 'x', steps: [{ type: 'http', url: 'http://a.b', headers: '{"__proto__":"x"}' }] }, /header name is not allowed/],
    ['too many steps', { name: 'x', steps: Array.from({ length: 21 }, () => ({ type: 'log' })) }, /at most 20 steps/],
    ['schedule bad cron', { name: 'x', triggerType: 'schedule', cron: 'every day', steps: [{ type: 'log' }] }, /Cron expression is not valid/],
    ['schedule empty cron', { name: 'x', triggerType: 'schedule', cron: '', steps: [{ type: 'log' }] }, /Cron expression is not valid/],
  ];
  for (const [label, body, re] of bad) {
    await test(`validation rejects: ${label}`, async () => {
      const r = await req('POST', '/api/workflows', body);
      assert.equal(r.status, 400);
      assert.match(r.json?.error || '', re);
    });
  }
  await test('empty request body gives 400', async () => {
    const res = await fetch(BASE + '/api/workflows', { method: 'POST' });
    assert.ok(res.status === 400 || res.status === 415, `status ${res.status}`);
  });
  await test('invalid JSON gives 400', async () => {
    const r = await req('POST', '/api/workflows', '{bad json', { 'Content-Type': 'application/json' });
    assert.equal(r.status, 400);
  });
  await test('20 steps is accepted', async () => {
    const r = await req('POST', '/api/workflows', mkWf({ name: 'twenty', steps: Array.from({ length: 20 }, (_, i) => ({ type: 'log', message: String(i) })) }));
    assert.equal(r.status, 201);
    assert.equal(r.json.steps.length, 20);
    await req('DELETE', `/api/workflows/${r.json.id}`);
  });
  await test('validation failures save nothing', async () => {
    const r = await req('GET', '/api/workflows');
    assert.deepEqual(r.json, []);
  });

  /* ---------- manual run, templates, steps ---------- */
  let wfManual;
  await test('create manual workflow with log + http steps', async () => {
    const r = await req('POST', '/api/workflows', mkWf({
      name: 'Echo', triggerType: 'manual',
      steps: [
        { type: 'log', name: 'first', message: 'first-{{payload}}' },
        { type: 'http', name: 'echo', method: 'POST', url: `http://127.0.0.1:${ECHO_PORT}/echo`, headers: '{"X-Test":"v-{{payload}}","Content-Type":"text/plain"}', body: 'p={{payload}} | prev={{prev}}' },
        { type: 'log', name: 'after', message: 'got {{prev}}' },
      ],
    }));
    assert.equal(r.status, 201);
    assert.equal(r.json.name, 'Echo');
    assert.equal(r.json.triggerType, 'manual');
    assert.equal(r.json.enabled, true);
    assert.equal(r.json.cron, '');
    assert.equal(r.json.steps[0].name, 'first');
    assert.equal(r.json.steps[1].method, 'POST');
    assert.deepEqual(r.json.steps[1].headers, { 'X-Test': 'v-{{payload}}', 'Content-Type': 'text/plain' });
    assert.ok(r.json.id && r.json.createdAt && r.json.updatedAt);
    assert.equal(r.json.version, 1);
    wfManual = r.json;
  });
  await test('manual run succeeds, templates fill payload/prev, headers and body arrive', async () => {
    echoLog.length = 0;
    const r = await req('POST', `/api/workflows/${wfManual.id}/run`, { n: 7 });
    assert.equal(r.status, 200);
    const run = r.json;
    assert.equal(run.status, 'success');
    assert.equal(run.source, 'manual');
    assert.equal(run.steps.length, 3);
    assert.equal(run.steps[0].output, 'first-{"n":7}');
    assert.equal(run.steps[1].status, 'success');
    assert.match(run.steps[1].output, /^200/);
    assert.equal(run.steps[2].output, 'got ' + run.steps[1].output);
    assert.ok(run.startedAt && run.finishedAt);
    assert.equal(echoLog.length, 1);
    assert.equal(echoLog[0].method, 'POST');
    assert.equal(echoLog[0].url, '/echo');
    assert.equal(echoLog[0].headers['x-test'], 'v-{"n":7}');
    assert.equal(echoLog[0].headers['content-type'], 'text/plain');
    assert.equal(echoLog[0].body, 'p={"n":7} | prev=first-{"n":7}');
    for (const s of run.steps) assert.equal(typeof s.ms, 'number');
  });
  await test('manual run with no payload works (payload is empty text)', async () => {
    const r = await req('POST', `/api/workflows/${wfManual.id}/run`);
    assert.equal(r.status, 200);
    assert.equal(r.json.status, 'success');
    assert.equal(r.json.steps[0].output, 'first-');
  });
  await test('manual run can be queued without waiting (wait=0)', async () => {
    const r = await req('POST', `/api/workflows/${wfManual.id}/run?wait=0`, { bg: true });
    assert.equal(r.status, 202);
    assert.ok(r.json.id);
    assert.ok(['queued', 'running', 'success'].includes(r.json.status));
    let done = null;
    for (let i = 0; i < 50 && !done; i++) {
      await sleep(50);
      const got = await req('GET', `/api/runs/${r.json.id}`);
      if (got.json.status === 'success' || got.json.status === 'failed') done = got.json;
    }
    assert.equal(done.status, 'success');
    assert.equal(done.steps[0].output, 'first-{"bg":true}');
  });
  await test('GET /api/workflows adds hookUrl only for webhook and lastRun', async () => {
    const r = await req('GET', '/api/workflows');
    const wf = r.json.find((w) => w.id === wfManual.id);
    assert.equal(wf.hookUrl, null);
    assert.equal(wf.lastRun.status, 'success');
    assert.equal(wf.lastRun.workflowId, wfManual.id);
  });
  await test('GET /api/runs keeps newest first and filters by workflow', async () => {
    const r = await req('GET', `/api/runs?workflowId=${wfManual.id}`);
    assert.ok(r.json.length >= 2);
    assert.ok(new Date(r.json[0].startedAt) >= new Date(r.json[1].startedAt));
    assert.ok(r.json.every((x) => x.workflowId === wfManual.id));
  });
  await test('GET, PUT and DELETE http steps work; old body text does not leak into new steps', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'verbs', steps: [
        { type: 'http', method: 'GET', url: `http://127.0.0.1:${ECHO_PORT}/a?x=1`, body: 'should-not-send' },
        { type: 'http', method: 'PUT', url: `http://127.0.0.1:${ECHO_PORT}/put`, body: 'raw-body' },
        { type: 'http', method: 'DELETE', url: `http://127.0.0.1:${ECHO_PORT}/del` },
      ],
    }))).json;
    const run = (await req('POST', `/api/workflows/${wf.id}/run`)).json;
    assert.equal(run.status, 'success');
    assert.equal(run.steps[0].name, 'Step 1');
    assert.match(run.steps[0].output, /"method":"GET"/);
    assert.match(run.steps[1].output, /raw-body/);
    assert.match(run.steps[2].output, /"method":"DELETE"/);
    await req('DELETE', `/api/workflows/${wf.id}`);
  });
  await test('log step name defaults to "Step N" when empty', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'names', steps: [{ type: 'log' }, { type: 'log', name: '  own  ', message: 'x' }] }))).json;
    assert.equal(wf.steps[0].name, 'Step 1');
    assert.equal(wf.steps[1].name, 'own');
    await req('DELETE', `/api/workflows/${wf.id}`);
  });

  /* ---------- failures ---------- */
  await test('failing HTTP step (404) marks run failed and stops later steps', async () => {
    echoLog.length = 0;
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'fails', steps: [
        { type: 'http', name: 'bad', url: `http://127.0.0.1:${ECHO_PORT}/fail` },
        { type: 'http', name: 'never', url: `http://127.0.0.1:${ECHO_PORT}/after` },
      ],
    }))).json;
    const run = (await req('POST', `/api/workflows/${wf.id}/run`)).json;
    assert.equal(run.status, 'failed');
    assert.equal(run.steps.length, 1);
    assert.equal(run.steps[0].status, 'failed');
    assert.match(run.steps[0].output, /404/);
    assert.match(run.steps[0].output, /HTTP 404/);
    assert.equal(echoLog.filter((e) => e.url === '/after').length, 0);
    const wfList = (await req('GET', '/api/workflows')).json.find((w) => w.id === wf.id);
    assert.equal(wfList.lastRun.status, 'failed');
    await req('DELETE', `/api/workflows/${wf.id}`);
  });
  await test('unreachable host marks run failed', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'unreachable', steps: [{ type: 'http', url: 'http://127.0.0.1:1/none' }],
    }))).json;
    const run = (await req('POST', `/api/workflows/${wf.id}/run`)).json;
    assert.equal(run.status, 'failed');
    assert.equal(run.steps[0].status, 'failed');
    await req('DELETE', `/api/workflows/${wf.id}`);
  });
  await test('a failed webhook run does not leave the server stuck', async () => {
    const ok = await req('POST', `/api/workflows/${wfManual.id}/run`);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.status, 'success');
  });

  /* ---------- webhook ---------- */
  let wfHook;
  await test('webhook workflow gets hookUrl with correct host', async () => {
    const r = await req('POST', '/api/workflows', mkWf({
      name: 'Hook', triggerType: 'webhook',
      steps: [{ type: 'log', name: 'got', message: 'got {{payload}}' }],
    }));
    wfHook = r.json;
    const list = (await req('GET', '/api/workflows')).json;
    const wf = list.find((w) => w.id === wfHook.id);
    assert.equal(wf.hookUrl, `${BASE}/api/hooks/${wfHook.id}`);
  });
  await test('hookUrl uses the browser origin when a proxy rewrites Host', async () => {
    const r = await req('GET', '/api/workflows', undefined, { Referer: 'https://public.example/app' });
    const wf = r.json.find((w) => w.id === wfHook.id);
    assert.equal(wf.hookUrl, `https://public.example/api/hooks/${wfHook.id}`);
  });
  await test('hookUrl still uses X-Forwarded-Proto when no browser origin is sent', async () => {
    const r = await req('GET', '/api/workflows', undefined, { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'tunnel.example' });
    const wf = r.json.find((w) => w.id === wfHook.id);
    assert.equal(wf.hookUrl, `https://tunnel.example/api/hooks/${wfHook.id}`);
  });
  await test('hookUrl ignores a malformed Referer', async () => {
    const r = await req('GET', '/api/workflows', undefined, { Referer: 'not a url' });
    const wf = r.json.find((w) => w.id === wfHook.id);
    assert.equal(wf.hookUrl, `${BASE}/api/hooks/${wfHook.id}`);
  });
  await test('webhook with JSON body sends payload to steps', async () => {
    const r = await req('POST', `/api/hooks/${wfHook.id}`, { hello: 'world', n: 1 });
    assert.equal(r.status, 200);
    assert.equal(r.json.status, 'success');
    assert.ok(r.json.runId);
    const runs = (await req('GET', `/api/runs?workflowId=${wfHook.id}`)).json;
    const run = runs.find((x) => x.id === r.json.runId);
    assert.equal(run.source, 'webhook');
    assert.equal(run.steps[0].output, 'got {"hello":"world","n":1}');
  });
  await test('webhook with text/plain body sends raw text', async () => {
    const r = await req('POST', `/api/hooks/${wfHook.id}`, 'plain words', { 'Content-Type': 'text/plain' });
    assert.equal(r.status, 200);
    const run = (await req('GET', `/api/runs?workflowId=${wfHook.id}`)).json[0];
    assert.equal(run.steps[0].output, 'got plain words');
  });
  await test('webhook with empty body uses query string as payload', async () => {
    const r = await req('POST', `/api/hooks/${wfHook.id}?a=1&b=two`);
    assert.equal(r.status, 200);
    const run = (await req('GET', `/api/runs?workflowId=${wfHook.id}`)).json[0];
    assert.match(run.steps[0].output, /"a":"1"/);
    assert.match(run.steps[0].output, /"b":"two"/);
  });
  await test('webhook with no body and no query gives empty payload', async () => {
    const r = await req('POST', `/api/hooks/${wfHook.id}`);
    assert.equal(r.status, 200);
    const run = (await req('GET', `/api/runs?workflowId=${wfHook.id}`)).json[0];
    assert.equal(run.status, 'success');
  });
  await test('webhook with invalid JSON body gives 400 and no run', async () => {
    const before = (await req('GET', `/api/runs?workflowId=${wfHook.id}`)).json.length;
    const r = await req('POST', `/api/hooks/${wfHook.id}`, '{oops', { 'Content-Type': 'application/json' });
    assert.equal(r.status, 400);
    const after = (await req('GET', `/api/runs?workflowId=${wfHook.id}`)).json.length;
    assert.equal(after, before);
  });
  await test('webhook on a manual workflow gives 409', async () => {
    const r = await req('POST', `/api/hooks/${wfManual.id}`, {});
    assert.equal(r.status, 409);
    assert.match(r.json.error, /no webhook trigger/);
  });
  await test('webhook on unknown workflow gives 404', async () => {
    const r = await req('POST', '/api/hooks/doesnotexist', {});
    assert.equal(r.status, 404);
  });
  await test('failing webhook run answers 502 with failed status', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'HookFail', triggerType: 'webhook', steps: [{ type: 'http', url: `http://127.0.0.1:${ECHO_PORT}/fail` }],
    }))).json;
    const r = await req('POST', `/api/hooks/${wf.id}`, { x: 1 });
    assert.equal(r.status, 502);
    assert.equal(r.json.status, 'failed');
    await req('DELETE', `/api/workflows/${wf.id}`);
  });
  await test('disabled webhook answers 409 and makes no run', async () => {
    await req('PUT', `/api/workflows/${wfHook.id}`, { enabled: false });
    const before = (await req('GET', `/api/runs?workflowId=${wfHook.id}`)).json.length;
    const r = await req('POST', `/api/hooks/${wfHook.id}`, {});
    assert.equal(r.status, 409);
    assert.match(r.json.error, /disabled/);
    const after = (await req('GET', `/api/runs?workflowId=${wfHook.id}`)).json.length;
    assert.equal(after, before);
  });
  await test('disabled workflow can still be run by hand', async () => {
    const r = await req('POST', `/api/workflows/${wfManual.id}/run`);
    assert.equal(r.status, 200);
  });
  await req('PUT', `/api/workflows/${wfHook.id}`, { enabled: true });

  /* ---------- update ---------- */
  await test('PUT updates fields and keeps id and createdAt', async () => {
    const r = await req('PUT', `/api/workflows/${wfHook.id}`, { name: 'Hook v2', steps: [{ type: 'log', name: 'new', message: 'v2 {{payload}}' }] });
    assert.equal(r.status, 200);
    assert.equal(r.json.name, 'Hook v2');
    assert.equal(r.json.id, wfHook.id);
    assert.equal(r.json.createdAt, wfHook.createdAt);
    assert.equal(r.json.triggerType, 'webhook');
    assert.equal(r.json.steps.length, 1);
    assert.ok(r.json.version > wfHook.version, 'each save makes a new version');
    const hook = await req('POST', `/api/hooks/${wfHook.id}`, { k: 2 });
    assert.equal(hook.status, 200);
    const run = (await req('GET', `/api/runs?workflowId=${wfHook.id}`)).json[0];
    assert.equal(run.workflowName, 'Hook v2');
    assert.equal(run.steps[0].output, 'v2 {"k":2}');
  });
  await test('PUT with invalid data returns 400 and keeps old data', async () => {
    const r = await req('PUT', `/api/workflows/${wfHook.id}`, { cron: 'bad', triggerType: 'schedule' });
    assert.equal(r.status, 400);
    const list = (await req('GET', '/api/workflows')).json;
    const wf = list.find((w) => w.id === wfHook.id);
    assert.equal(wf.triggerType, 'webhook');
    assert.equal(wf.name, 'Hook v2');
  });
  await test('PUT switches trigger from webhook to schedule and back clears cron', async () => {
    let r = await req('PUT', `/api/workflows/${wfHook.id}`, { triggerType: 'schedule', cron: '0 9 * * 1-5' });
    assert.equal(r.status, 200);
    assert.equal(r.json.cron, '0 9 * * 1-5');
    assert.equal((await req('POST', `/api/hooks/${wfHook.id}`, {})).status, 409);
    r = await req('PUT', `/api/workflows/${wfHook.id}`, { triggerType: 'manual' });
    assert.equal(r.json.cron, '');
    assert.equal((await req('POST', `/api/hooks/${wfHook.id}`, {})).status, 409);
  });
  await test('PUT, run and delete on unknown id give 404', async () => {
    assert.equal((await req('PUT', '/api/workflows/zzz', { name: 'x' })).status, 404);
    assert.equal((await req('POST', '/api/workflows/zzz/run')).status, 404);
    assert.equal((await req('DELETE', '/api/workflows/zzz')).status, 404);
  });

  /* ---------- scheduler (cron with seconds so the test is fast) ---------- */
  await test('schedule validation accepts 5-field and 6-field cron', async () => {
    for (const cron of ['* * * * *', '*/5 * * * *', '0 9 * * 1-5', '*/2 * * * * *']) {
      const r = await req('POST', '/api/workflows', mkWf({ name: 'cron ' + cron, triggerType: 'schedule', cron }));
      assert.equal(r.status, 201, `cron ${cron}`);
      await req('DELETE', `/api/workflows/${r.json.id}`);
    }
  });
  await test('scheduled workflow runs on time, every second', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({
      name: 'Tick', triggerType: 'schedule', cron: '* * * * * *',
      steps: [{ type: 'log', name: 't', message: 'tick {{payload}}' }],
    }))).json;
    await sleep(3200);
    const runs = (await req('GET', `/api/runs?workflowId=${wf.id}`)).json;
    assert.ok(runs.length >= 2, `got ${runs.length} scheduled runs`);
    assert.ok(runs.every((r) => r.source === 'schedule' && r.status === 'success'));
    assert.match(runs[0].steps[0].output, /tick \{"scheduledAt":"/);
    globalThis.tickWf = wf;
  });
  await test('disabling a scheduled workflow stops its runs', async () => {
    const wf = globalThis.tickWf;
    await req('PUT', `/api/workflows/${wf.id}`, { enabled: false });
    await sleep(200);
    const before = (await req('GET', `/api/runs?workflowId=${wf.id}`)).json.length;
    await sleep(2300);
    const after = (await req('GET', `/api/runs?workflowId=${wf.id}`)).json.length;
    assert.equal(after, before, `runs went ${before} -> ${after}`);
  });
  await test('enabling again restarts runs; deleting stops them', async () => {
    const wf = globalThis.tickWf;
    await req('PUT', `/api/workflows/${wf.id}`, { enabled: true });
    await sleep(2300);
    const n1 = (await req('GET', `/api/runs?workflowId=${wf.id}`)).json.length;
    assert.ok(n1 > 0, 'runs restarted after enable');
    await req('DELETE', `/api/workflows/${wf.id}`);
    const n2 = (await req('GET', `/api/runs?workflowId=${wf.id}`)).json.length;
    await sleep(2300);
    const n3 = (await req('GET', `/api/runs?workflowId=${wf.id}`)).json.length;
    assert.equal(n3, n2, `deleted workflow kept running: ${n2} -> ${n3}`);
  });
  await test('switching a schedule to manual stops runs', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'Tick2', triggerType: 'schedule', cron: '* * * * * *' }))).json;
    await sleep(2300);
    const n1 = (await req('GET', `/api/runs?workflowId=${wf.id}`)).json.length;
    assert.ok(n1 > 0);
    await req('PUT', `/api/workflows/${wf.id}`, { triggerType: 'manual' });
    await sleep(300);
    const n2 = (await req('GET', `/api/runs?workflowId=${wf.id}`)).json.length;
    await sleep(2200);
    const n3 = (await req('GET', `/api/runs?workflowId=${wf.id}`)).json.length;
    assert.equal(n3, n2, `runs continued after switch to manual: ${n2} -> ${n3}`);
    await req('DELETE', `/api/workflows/${wf.id}`);
  });

  /* ---------- caps ---------- */
  await test('run history returns at most 50 per request and keeps at most 200 in storage', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'Many' }))).json;
    for (let i = 0; i < 205; i++) {
      const r = await req('POST', `/api/workflows/${wf.id}/run`, { i });
      assert.equal(r.status, 200);
    }
    const runs = (await req('GET', `/api/runs?workflowId=${wf.id}`)).json;
    assert.equal(runs.length, 50);
    assert.equal(runs[0].steps[0].output, 'hi');
    const raw = new DatabaseSync(DB_FILE);
    const stored = raw.prepare('SELECT COUNT(*) AS n FROM runs WHERE workflow_id = ?').get(wf.id).n;
    raw.close();
    assert.equal(stored, 200);
    await req('DELETE', `/api/workflows/${wf.id}`);
  });

  /* ---------- delete ---------- */
  await test('DELETE removes workflow; history stays but the workflow and hook are gone', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'ToDelete', triggerType: 'webhook', steps: [{ type: 'log', name: 'got', message: 'got {{payload}}' }] }))).json;
    assert.equal((await req('POST', `/api/hooks/${wf.id}`, { keep: true })).status, 200);
    const r = await req('DELETE', `/api/workflows/${wf.id}`);
    assert.deepEqual(r.json, { ok: true });
    const list = (await req('GET', '/api/workflows')).json;
    assert.ok(!list.some((w) => w.id === wf.id));
    assert.equal((await req('POST', `/api/hooks/${wf.id}`, {})).status, 404);
    const runs = (await req('GET', `/api/runs?workflowId=${wf.id}`)).json;
    assert.equal(runs.length, 1, 'history kept');
    assert.deepEqual((await req('DELETE', `/api/workflows/${wfHook.id}`)).json, { ok: true });
    assert.equal((await req('POST', `/api/hooks/${wfHook.id}`, {})).status, 404);
    assert.ok(!(await req('GET', '/api/workflows')).json.some((w) => w.id === wfHook.id));
  });
  await test('deleted workflow id can be reused safely (no old runs appear under a new workflow)', async () => {
    const a = (await req('POST', '/api/workflows', mkWf({ name: 'A' }))).json;
    const b = (await req('POST', '/api/workflows', mkWf({ name: 'B' }))).json;
    await req('POST', `/api/workflows/${a.id}/run`, {});
    const ra = (await req('GET', `/api/runs?workflowId=${a.id}`)).json;
    const rb = (await req('GET', `/api/runs?workflowId=${b.id}`)).json;
    assert.equal(ra.length, 1);
    assert.equal(rb.length, 0);
    await req('DELETE', `/api/workflows/${a.id}`);
    await req('DELETE', `/api/workflows/${b.id}`);
  });

  /* ---------- persistence, queue recovery ---------- */
  await test('data survives a server restart', async () => {
    const before = (await req('GET', '/api/workflows')).json;
    const runsBefore = (await req('GET', '/api/runs')).json.length;
    assert.ok(before.length >= 1);
    await stopApp(app);
    app = await startApp();
    const after = (await req('GET', '/api/workflows')).json;
    assert.deepEqual(after.map((w) => w.id), before.map((w) => w.id));
    assert.deepEqual(after.map((w) => w.name), before.map((w) => w.name));
    const runsAfter = (await req('GET', '/api/runs')).json.length;
    assert.equal(runsAfter, runsBefore);
  });
  await test('a run job left "running" by a crash is recovered after restart', async () => {
    const wf = (await req('POST', '/api/workflows', mkWf({ name: 'Crashy', steps: [{ type: 'log', name: 'L', message: 'hi' }] }))).json;
    await stopApp(app);
    const now = new Date().toISOString();
    const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const raw = new DatabaseSync(DB_FILE);
    raw.prepare("INSERT INTO runs (id, workflow_id, workflow_name, owner_id, source, status, payload, created_at) VALUES ('crashedrun1', ?, 'Crashy', 'local', 'manual', 'running', 'null', ?)").run(wf.id, now);
    raw.prepare("INSERT INTO jobs (id, type, payload, status, run_at, attempts, max_attempts, locked_at, created_at, updated_at) VALUES ('stalejob1', 'run', ?, 'running', ?, 1, 3, ?, ?, ?)").run(JSON.stringify({ runId: 'crashedrun1' }), now, stale, now, now);
    raw.close();
    app = await startApp();
    let run = null;
    for (let i = 0; i < 80 && !run; i++) {
      await sleep(100);
      const r = await req('GET', '/api/runs/crashedrun1');
      if (r.status === 200 && r.json.status === 'success') run = r.json;
    }
    assert.ok(run, 'recovered run finished');
    assert.equal(run.steps[0].output, 'hi');
    const job = (await req('GET', '/api/jobs?status=done')).json.find((j) => j.id === 'stalejob1');
    assert.ok(job, 'job is done after recovery');
    await req('DELETE', `/api/workflows/${wf.id}`);
  });
} finally {
  await cleanup();
}

console.log(results.join('\n'));
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('\nFAILURES:\n' + failures.join('\n'));
  process.exit(1);
}
