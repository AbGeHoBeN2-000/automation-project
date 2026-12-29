'use strict';

// Workflow validation and cleanup. Used for API saves, import and version restore.

const crypto = require('node:crypto');
const cron = require('node-cron');

const TRIGGERS = ['webhook', 'schedule', 'manual'];
const STEP_TYPES = ['http', 'log', 'delay', 'filter', 'loop', 'code', 'workflow'];
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const FILTER_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'notContains', 'exists', 'notExists', 'matches'];
const AUTH_MODES = ['none', 'bearer', 'hmac', 'header'];
const NOTIFY_TYPES = ['webhook', 'slack', 'discord', 'telegram'];
const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
const BLOCKED_HEADER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const LIMITS = { maxTopSteps: 20, maxSubSteps: 10, maxDepth: 3, maxTotalNodes: 100, maxCodeChars: 20000 };

const newId = () => crypto.randomBytes(6).toString('hex');

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function intInRange(value, min, max, fallback, label, field) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label}: ${field} must be a whole number from ${min} to ${max}`);
  return n;
}

function cleanHeaders(raw, label) {
  const headers = {};
  const add = (k, v) => {
    if (BLOCKED_HEADER_KEYS.has(String(k).toLowerCase())) throw new Error(`${label}: header name is not allowed`);
    headers[k] = String(v);
  };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) add(k, v);
    return headers;
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (!isPlainObject(parsed)) throw new Error('not an object');
      for (const [k, v] of Object.entries(parsed)) add(k, v);
    } catch (err) {
      if (err.message && err.message.includes('header name is not allowed')) throw err;
      throw new Error(`${label}: headers must be valid JSON`, { cause: err });
    }
  }
  return headers;
}

function cleanSteps(list, opts) {
  const { depth, prefix, counter } = opts;
  if (!Array.isArray(list)) throw new Error('Steps must be a list');
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    const label = prefix ? `Step ${prefix}${i + 1}` : `Step ${i + 1}`;
    if (!isPlainObject(s)) throw new Error(`${label}: invalid step`);
    counter.n++;
    if (counter.n > LIMITS.maxTotalNodes) throw new Error(`Workflow is too large (max ${LIMITS.maxTotalNodes} steps including nested steps)`);
    if (!STEP_TYPES.includes(s.type)) throw new Error(`${label}: unknown type`);
    const name = String(s.name || '').trim() || label;
    if (name.length > 120) throw new Error(`${label}: step name is too long (max 120 characters)`);
    const clean = { type: s.type, name };

    if (s.type === 'log') {
      clean.message = String(s.message ?? '');
      out.push(clean);
      continue;
    }

    if (s.type === 'http') {
      const url = String(s.url ?? '').trim();
      if (!/^https?:\/\//i.test(url)) throw new Error(`${label}: URL must start with http:// or https://`);
      const method = String(s.method || 'GET').toUpperCase();
      if (!HTTP_METHODS.includes(method)) throw new Error(`${label}: unsupported method`);
      clean.method = method;
      clean.url = url;
      clean.headers = cleanHeaders(s.headers, label);
      clean.body = String(s.body ?? '');
      clean.timeoutMs = intInRange(s.timeoutMs, 50, 60000, 15000, label, 'timeoutMs');
      clean.retries = intInRange(s.retries, 0, 5, 0, label, 'retries');
      clean.retryDelayMs = intInRange(s.retryDelayMs, 0, 30000, 500, label, 'retryDelayMs');
      clean.continueOnError = s.continueOnError === true;
      out.push(clean);
      continue;
    }

    if (s.type === 'delay') {
      clean.ms = intInRange(s.ms, 0, 300000, 1000, label, 'ms');
      out.push(clean);
      continue;
    }

    if (s.type === 'filter') {
      if (depth + 1 > LIMITS.maxDepth) throw new Error(`${label}: steps are nested too deep (max ${LIMITS.maxDepth} levels)`);
      const c = isPlainObject(s.condition) ? s.condition : {};
      const op = String(c.op || 'exists');
      if (!FILTER_OPS.includes(op)) throw new Error(`${label}: unknown condition op "${op}"`);
      clean.condition = { left: String(c.left ?? '{{prev}}').trim() || '{{prev}}', op, right: String(c.right ?? '') };
      const checkBranch = (value, field) => {
        if (value !== undefined && !Array.isArray(value)) throw new Error(`${label}: ${field} must be a list of steps`);
        const arr = value || [];
        if (arr.length > LIMITS.maxSubSteps) throw new Error(`${label}: ${field} can have at most ${LIMITS.maxSubSteps} steps`);
        return cleanSteps(arr, { depth: depth + 1, prefix: `${prefix}${i + 1}.`, counter });
      };
      clean.then = checkBranch(s.then, 'then');
      clean.else = checkBranch(s.else, 'else');
      out.push(clean);
      continue;
    }

    if (s.type === 'loop') {
      if (depth + 1 > LIMITS.maxDepth) throw new Error(`${label}: steps are nested too deep (max ${LIMITS.maxDepth} levels)`);
      const items = String(s.items ?? '').trim();
      if (!items) throw new Error(`${label}: loop needs items, for example {{prev}}`);
      clean.items = items;
      clean.maxIterations = intInRange(s.maxIterations, 1, 500, 100, label, 'maxIterations');
      if (!Array.isArray(s.body) || s.body.length === 0) throw new Error(`${label}: loop needs at least one step in body`);
      if (s.body.length > LIMITS.maxSubSteps) throw new Error(`${label}: body can have at most ${LIMITS.maxSubSteps} steps`);
      clean.body = cleanSteps(s.body, { depth: depth + 1, prefix: `${prefix}${i + 1}.`, counter });
      out.push(clean);
      continue;
    }

    if (s.type === 'code') {
      const code = String(s.code ?? '');
      if (!code.trim()) throw new Error(`${label}: code is empty`);
      if (code.length > LIMITS.maxCodeChars) throw new Error(`${label}: code is too long (max ${LIMITS.maxCodeChars} characters)`);
      clean.code = code;
      clean.timeoutMs = intInRange(s.timeoutMs, 50, 5000, 1000, label, 'timeoutMs');
      out.push(clean);
      continue;
    }

    if (s.type === 'workflow') {
      clean.workflowId = String(s.workflowId ?? '').trim();
      if (!clean.workflowId) throw new Error(`${label}: choose the workflow to start`);
      clean.payload = String(s.payload ?? '');
      out.push(clean);
      continue;
    }
  }
  return out;
}

function cleanWebhookAuth(input) {
  const a = isPlainObject(input) ? input : {};
  const mode = AUTH_MODES.includes(a.mode) ? a.mode : 'none';
  if (mode === 'none') return { mode: 'none' };
  const secretName = String(a.secretName || '').trim();
  if (!SECRET_NAME_RE.test(secretName)) throw new Error('Webhook auth needs a secret name (capital letters, digits and _, e.g. HOOK_SECRET)');
  if (mode === 'bearer') return { mode, secretName };
  if (mode === 'header') {
    const headerName = String(a.headerName || '').trim();
    if (!HEADER_NAME_RE.test(headerName)) throw new Error('Custom header auth needs a header name (letters, digits and -, e.g. X-Api-Key)');
    return { mode, secretName, headerName };
  }
  // hmac
  const headerName = String(a.headerName || '').trim() || 'X-Hub-Signature-256';
  if (!HEADER_NAME_RE.test(headerName)) throw new Error('Signature header name must use letters, digits and -');
  const timestampHeader = String(a.timestampHeader || '').trim();
  if (timestampHeader && !HEADER_NAME_RE.test(timestampHeader)) throw new Error('Timestamp header name must use letters, digits and -');
  return { mode, secretName, headerName, timestampHeader, toleranceSec: intInRange(a.toleranceSec, 0, 3600, 300, 'Webhook auth', 'toleranceSec') };
}

function cleanNotify(input) {
  const n = isPlainObject(input) ? input : {};
  const channels = [];
  if (n.channels !== undefined && !Array.isArray(n.channels)) throw new Error('Alert channels must be a list');
  const rawChannels = Array.isArray(n.channels) ? n.channels : [];
  if (rawChannels.length > 5) throw new Error('A workflow can have at most 5 alert channels');
  rawChannels.forEach((c, i) => {
    const label = `Alert channel ${i + 1}`;
    if (!isPlainObject(c)) throw new Error(`${label} is not valid`);
    if (!NOTIFY_TYPES.includes(c.type)) throw new Error(`${label}: type must be webhook, slack, discord or telegram`);
    const url = String(c.url ?? '').trim();
    if (!url) throw new Error(`${label}: URL is required`);
    if (url.length > 2000) throw new Error(`${label}: URL is too long`);
    const ch = { type: c.type, url };
    if (c.type === 'telegram') {
      ch.chatId = String(c.chatId ?? '').trim();
      if (!ch.chatId) throw new Error(`${label}: telegram needs a chatId`);
    }
    channels.push(ch);
  });
  const cooldownSec = intInRange(n.cooldownSec, 0, 86400, 300, 'Alerts', 'cooldownSec');
  const onFailure = n.onFailure === undefined ? channels.length > 0 : n.onFailure === true;
  return { onFailure, cooldownSec, channels };
}

function cleanWorkflow(input, existing, { ownerId = 'local' } = {}) {
  if (!isPlainObject(input)) throw new Error('Workflow data is required');
  const name = String(input.name || '').trim();
  if (!name) throw new Error('Name is required');
  if (name.length > 120) throw new Error('Name is too long (max 120 characters)');

  const triggerType = TRIGGERS.includes(input.triggerType) ? input.triggerType : 'manual';
  const cronExpr = String(input.cron || '').trim();
  if (triggerType === 'schedule') {
    if (!cron.validate(cronExpr)) throw new Error('Cron expression is not valid');
  }

  const stepsIn = Array.isArray(input.steps) ? input.steps : [];
  if (stepsIn.length === 0) throw new Error('Add at least one step');
  if (stepsIn.length > LIMITS.maxTopSteps) throw new Error(`A workflow can have at most ${LIMITS.maxTopSteps} steps`);
  const steps = cleanSteps(stepsIn, { depth: 0, prefix: '', counter: { n: 0 } });

  const webhookAuth = cleanWebhookAuth(input.webhookAuth);
  const notify = cleanNotify(input.notify);

  const id = existing ? existing.id : newId();
  if (steps.some((s) => s.type === 'workflow' && s.workflowId === id)) throw new Error('A workflow cannot start itself');

  const now = new Date().toISOString();
  return {
    id,
    ownerId: existing ? existing.ownerId : ownerId,
    name,
    triggerType,
    cron: triggerType === 'schedule' ? cronExpr : '',
    enabled: input.enabled !== false,
    steps,
    webhookAuth,
    notify,
    version: existing ? existing.version + 1 : 1,
    createdAt: existing ? existing.createdAt : now,
    updatedAt: now,
  };
}

module.exports = {
  cleanWorkflow, cleanWebhookAuth, cleanNotify, SECRET_NAME_RE, HEADER_NAME_RE,
  TRIGGERS, STEP_TYPES, FILTER_OPS, AUTH_MODES, NOTIFY_TYPES, LIMITS,
};
