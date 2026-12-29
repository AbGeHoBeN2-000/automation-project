'use strict';

// Runs workflow steps. Step types: http, log, delay, filter, loop, code, workflow.
// Each step reports a record through onStep (the run service saves it).

const { Worker } = require('node:worker_threads');
const { render, tryParseJson } = require('./templates');
const { fetchSafe } = require('./ssrf');

const MAX_RECORDS = 500;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class HaltError extends Error {}

function textOf(value) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function truncate(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}\n… [${s.length - max} more characters]` : s;
}

async function readBodyCapped(res, maxBytes) {
  if (!res.body) return { text: '', truncated: false };
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.length > maxBytes) {
      const room = Math.max(0, maxBytes - total);
      if (room) chunks.push(Buffer.from(value.subarray(0, room)));
      truncated = true;
      try { await reader.cancel(); } catch { /* ignore */ }
      break;
    }
    chunks.push(Buffer.from(value));
    total += value.length;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}

function looseEq(left, right) {
  if (left === right) return true;
  if (left === undefined || left === null) return right === '' || right === undefined || right === null;
  if (typeof left === 'object') {
    const asText = JSON.stringify(left);
    if (right === asText) return true;
    try { return JSON.stringify(JSON.parse(String(right))) === asText; } catch { return false; }
  }
  if (typeof left === 'number' || typeof left === 'boolean') {
    if (right === '' || right === undefined || right === null) return false;
    if (typeof right !== 'object' && String(right).trim() !== '' && Number(right) === Number(left)) return true;
    return String(left) === String(right);
  }
  return String(left) === textOf(right);
}

function evalCondition(condition, state) {
  const left = render(condition.left || '{{prev}}', state);
  const op = condition.op || 'exists';
  const exists = !(left === undefined || left === null || left === '');
  if (op === 'exists') return exists;
  if (op === 'notExists') return !exists;
  const right = render(condition.right ?? '', state);
  switch (op) {
    case 'eq': return looseEq(left, right);
    case 'neq': return !looseEq(left, right);
    case 'contains': return textOf(left).includes(textOf(right));
    case 'notContains': return !textOf(left).includes(textOf(right));
    case 'matches': {
      let re;
      try { re = new RegExp(textOf(right)); } catch { throw new Error(`Invalid regular expression "${textOf(right)}"`); }
      return re.test(textOf(left));
    }
    case 'gt': case 'gte': case 'lt': case 'lte': {
      const a = Number(left);
      const b = Number(right);
      if (left === '' || left === null || left === undefined || right === '' || right === null || right === undefined || !Number.isFinite(a) || !Number.isFinite(b)) return false;
      if (op === 'gt') return a > b;
      if (op === 'gte') return a >= b;
      if (op === 'lt') return a < b;
      return a <= b;
    }
    default:
      throw new Error(`Unknown condition op "${op}"`);
  }
}

/* ---------- code step: worker thread + vm context + memory and time limits ---------- */

const CODE_WRAPPER = `
'use strict';
const vm = require('node:vm');
const { parentPort, workerData } = require('node:worker_threads');
const { code, vars, timeoutMs } = workerData;
(async () => {
  const sandbox = Object.create(null);
  for (const key of Object.keys(vars)) sandbox[key] = vars[key];
  sandbox.console = { log() {}, warn() {}, error() {} };
  const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
  const script = new vm.Script('(async () => {\\n' + code + '\\n})()', { filename: 'code-step.js' });
  const value = await script.runInContext(context, { timeout: timeoutMs });
  if (typeof value === 'function') throw new Error('Return a JSON value, not a function');
  const json = JSON.stringify(value === undefined ? null : value);
  if (json === undefined) throw new Error('The result cannot be turned into JSON');
  if (json.length > 200000) throw new Error('Code step output is too large (max 200000 characters)');
  parentPort.postMessage({ ok: true, json });
})().catch((err) => parentPort.postMessage({ ok: false, error: String((err && err.message) || err) }));
`;

function runCodeStep(code, vars, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };
    const worker = new Worker(CODE_WRAPPER, {
      eval: true,
      workerData: { code, vars, timeoutMs },
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 4 },
    });
    timer = setTimeout(() => {
      finish(reject, new Error(`Code step timed out after ${timeoutMs} ms`));
      worker.terminate().catch(() => {});
    }, timeoutMs + 300);
    worker.once('message', (msg) => {
      if (msg && msg.ok) finish(resolve, JSON.parse(msg.json));
      else if (msg && /Script execution timed out/i.test(String(msg.error || ''))) finish(reject, new Error(`Code step timed out after ${timeoutMs} ms`));
      else finish(reject, new Error(`Code step failed: ${msg && msg.error ? msg.error : 'unknown error'}`));
      worker.terminate().catch(() => {});
    });
    worker.once('error', (err) => {
      finish(reject, new Error(`Code step failed: ${err && err.message ? err.message : err}`));
    });
    worker.once('exit', (exitCode) => {
      if (!settled) finish(reject, new Error(`Code step stopped without a result (exit code ${exitCode})`));
    });
  });
}

/* ---------- http step ---------- */

async function runHttpStep(step, state, { allowPrivate, maxResponseBytes }) {
  const attempts = 1 + (step.retries || 0);
  let lastOutput = '';
  for (let a = 1; a <= attempts; a++) {
    try {
      const url = textOf(render(step.url, state));
      const headers = {};
      for (const [k, v] of Object.entries(step.headers || {})) headers[k] = textOf(render(v, state));
      let body;
      if (!['GET', 'DELETE'].includes(step.method) && step.body !== undefined && step.body !== null && step.body !== '') {
        const b = render(step.body, state);
        body = typeof b === 'string' ? b : JSON.stringify(b);
      }
      const res = await fetchSafe(url, { method: step.method, headers, body, signal: AbortSignal.timeout(step.timeoutMs || 15000) }, { allowPrivate });
      const { text, truncated } = await readBodyCapped(res, maxResponseBytes);
      const shown = text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
      const output = `${res.status} ${res.statusText} ${shown}${truncated ? `\n… [response body was cut at ${maxResponseBytes} bytes]` : ''}`.trim();
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.code = 'HTTP_ERROR';
        err.retryable = res.status === 408 || res.status === 429 || res.status >= 500;
        const ra = res.headers.get('retry-after');
        if (ra && /^\d+$/.test(ra.trim())) err.retryAfterSec = Math.min(Number(ra.trim()), 60);
        err.partialOutput = output;
        throw err;
      }
      return { output, attempts: a, value: tryParseJson(text) };
    } catch (err) {
      if (err && err.partialOutput) lastOutput = err.partialOutput;
      const nonRetryable = (err && err.retryable === false) || (err && ['SSRF_BLOCKED', 'INVALID_URL', 'TEMPLATE', 'DNS_FAILED', 'TOO_MANY_REDIRECTS'].includes(err.code));
      const described = describeFetchError(err, step);
      if (a >= attempts || nonRetryable) {
        const out = new Error(`${described}${a > 1 ? ` (after ${a} attempts)` : ''}`);
        out.code = err && err.code;
        out.attempts = a;
        if (lastOutput) out.output = lastOutput;
        throw out;
      }
      let wait = (step.retryDelayMs ?? 500) * 2 ** (a - 1);
      if (err && err.retryAfterSec) wait = Math.min(Math.max(wait, err.retryAfterSec * 1000), 10000);
      wait = Math.min(wait, 30000);
      await sleep(wait);
    }
  }
  throw new Error('HTTP step failed');
}

function describeFetchError(err, step) {
  if (!err) return 'Request failed';
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return `Request timed out after ${step.timeoutMs || 15000} ms`;
  if (err.message === 'fetch failed') {
    const code = err.cause && (err.cause.code || err.cause.name);
    return code ? `Request failed (${code})` : 'Request failed';
  }
  return err.message || String(err);
}

/* ---------- main runner ---------- */

async function runWorkflowRun(opts) {
  const {
    workflow, payload, secrets, allowPrivate = false, startAt = 0, seed = {},
    onStep = null, enqueueWorkflow = null, limits = {}, runInfo = {},
  } = opts;
  const maxOutputChars = limits.maxOutputChars || 20000;
  const maxResponseBytes = limits.maxResponseBytes || 262144;
  const state = {
    payload,
    prev: seed.prev !== undefined ? seed.prev : '',
    prevValue: seed.prevValue !== undefined ? seed.prevValue : '',
    item: undefined,
    index: undefined,
    steps: Array.isArray(seed.steps) ? [...seed.steps] : [],
    secrets: secrets || {},
  };
  let status = 'success';
  let error = null;
  let idx = 0;
  let recCount = 0;

  async function exec(step, level, topIndex) {
    if (recCount >= MAX_RECORDS) throw new HaltError(`Too many steps in one run (max ${MAX_RECORDS})`);
    recCount++;
    const record = {
      idx: idx++, topIndex, depth: level, name: step.name, type: step.type,
      status: 'success', startedAt: new Date().toISOString(), ms: 0, attempts: 1, output: '', error: null,
    };
    const started = Date.now();
    let preservePrev = false;
    let value;
    try {
      if (step.type === 'log') {
        record.output = textOf(render(step.message, state));
        value = record.output;
      } else if (step.type === 'http') {
        const result = await runHttpStep(step, state, { allowPrivate, maxResponseBytes });
        record.output = result.output;
        record.attempts = result.attempts;
        value = result.value;
      } else if (step.type === 'delay') {
        await sleep(step.ms);
        record.output = `waited ${step.ms} ms`;
        value = record.output;
      } else if (step.type === 'filter') {
        const cond = evalCondition(step.condition || {}, state);
        const branch = (cond ? step.then : step.else) || [];
        record.output = `condition is ${cond}: ${branch.length ? `runs ${branch.length} step(s) from the ${cond ? 'then' : 'else'} branch` : `nothing to do in the ${cond ? 'then' : 'else'} branch`}`;
        value = cond;
        for (const sub of branch) {
          const r = await exec(sub, level + 1, topIndex);
          if (r.status !== 'success' && !sub.continueOnError) throw new HaltError(r.error || `Step "${sub.name}" failed`);
        }
        preservePrev = branch.length > 0;
      } else if (step.type === 'loop') {
        let items = render(step.items, state);
        if (typeof items === 'string') {
          const t = items.trim();
          if (t.startsWith('[')) {
            try { items = JSON.parse(t); } catch { throw new Error(`Loop "${step.name}": items is not valid JSON`); }
          }
        }
        if (!Array.isArray(items)) throw new Error(`Loop "${step.name}": items must be an array (for example {{prev}} from an API that returns a list)`);
        const max = Math.min(step.maxIterations || 100, items.length);
        for (let i = 0; i < max; i++) {
          state.item = items[i];
          state.index = i;
          for (const sub of step.body) {
            const r = await exec(sub, level + 1, topIndex);
            if (r.status !== 'success' && !sub.continueOnError) {
              state.item = undefined;
              state.index = undefined;
              throw new HaltError(r.error || `Step "${sub.name}" failed`);
            }
          }
        }
        state.item = undefined;
        state.index = undefined;
        record.output = `looped over ${max} item(s)${items.length > max ? ` (stopped at maxIterations=${max}; ${items.length} items in total)` : ''}`;
        value = record.output;
        preservePrev = max > 0 && step.body.length > 0;
      } else if (step.type === 'code') {
        const vars = {
          payload: state.payload === undefined ? null : state.payload,
          prev: state.prev,
          prevValue: state.prevValue === undefined ? null : state.prevValue,
          item: state.item === undefined ? null : state.item,
          index: state.index === undefined ? null : state.index,
          steps: state.steps,
          secrets: state.secrets,
        };
        const out = await runCodeStep(step.code, vars, step.timeoutMs || 1000);
        value = out;
        record.output = typeof out === 'string' ? out : JSON.stringify(out === undefined ? null : out);
      } else if (step.type === 'workflow') {
        if (!enqueueWorkflow) throw new Error('Workflow steps are not available in dry runs and step tests');
        const targetId = textOf(render(step.workflowId, state));
        const nextPayload = step.payload ? render(step.payload, state) : state.prev;
        const res = await enqueueWorkflow({ workflowId: targetId, payload: nextPayload === '' ? undefined : nextPayload, depth: (runInfo.depth || 0) + 1 });
        record.output = `queued workflow ${targetId} as run ${res.runId}`;
        value = { runId: res.runId, workflowId: targetId };
      } else {
        throw new Error(`Unknown step type "${step.type}"`);
      }
    } catch (err) {
      record.status = 'failed';
      record.error = String(err && err.message ? err.message : err);
      if (err && Number.isInteger(err.attempts)) record.attempts = err.attempts;
      if (!record.output && err && err.output) record.output = err.output;
      if (!record.output) record.output = record.error;
      else if (!record.output.includes(record.error)) record.output += `\n${record.error}`;
    }
    record.ms = Date.now() - started;
    record.output = truncate(record.output, maxOutputChars);
    record.error = record.error ? truncate(record.error, 2000) : null;
    if (record.status === 'success') {
      if (!preservePrev) {
        state.prev = record.output;
        state.prevValue = value !== undefined ? value : tryParseJson(record.output);
      }
      if (level === 0) state.steps[topIndex] = state.prevValue;
    } else if (step.continueOnError) {
      state.prev = record.output;
      state.prevValue = record.error;
    }
    if (onStep) await onStep({ ...record });
    return record;
  }

  for (let i = startAt; i < workflow.steps.length; i++) {
    const step = workflow.steps[i];
    let rec;
    try {
      rec = await exec(step, 0, i);
    } catch (err) {
      if (err instanceof HaltError) {
        status = 'failed';
        error = err.message;
        break;
      }
      throw err;
    }
    if (rec.status !== 'success' && !step.continueOnError) {
      status = 'failed';
      error = rec.error || 'Step failed';
      break;
    }
  }
  return { status, error, prev: state.prev, prevValue: state.prevValue, steps: state.steps };
}

module.exports = { runWorkflowRun, runCodeStep, evalCondition, truncate, readBodyCapped, sleep };
