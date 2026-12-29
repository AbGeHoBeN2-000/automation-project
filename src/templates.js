'use strict';

// Templates: {{payload}}, {{prev}}, {{item}}, {{index}}, {{steps.0}}, {{secrets.NAME}}
// and dot / bracket paths such as {{prev.data.items[0].id}}.
// A text that is exactly one placeholder returns the raw value (object, number, array...).

class TemplateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TemplateError';
    this.code = 'TEMPLATE';
  }
}

const ROOTS = new Set(['payload', 'prev', 'item', 'index', 'steps', 'secrets']);
const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_$.[\]-]+)\s*\}\}/g;
const ONLY_PLACEHOLDER = /^\{\{\s*([A-Za-z0-9_$.[\]-]+)\s*\}\}$/;

function stringify(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function tryParseJson(text) {
  if (typeof text !== 'string') return text;
  const t = text.trim();
  if (!((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']')))) return text;
  try {
    return JSON.parse(t);
  } catch {
    return text;
  }
}

function resolve(expr, ctx) {
  const segs = String(expr).replace(/\[(\d+)\]/g, '.$1').split('.').filter((s) => s !== '');
  if (!segs.length) throw new TemplateError('Empty template name');
  const root = segs[0];
  if (!ROOTS.has(root)) throw new TemplateError(`Unknown template name "{{${root}}}"`);
  if (root === 'secrets') {
    if (segs.length < 2) throw new TemplateError('Template secrets needs a name, for example {{secrets.API_KEY}}');
    const name = segs[1];
    const secrets = ctx.secrets || {};
    if (!Object.prototype.hasOwnProperty.call(secrets, name)) throw new TemplateError(`Secret "${name}" is not set`);
    return secrets[name];
  }
  let cur;
  if (root === 'prev') {
    // {{prev}} keeps the old text form; {{prev.x}} reads the structured value when there is one.
    if (segs.length === 1) return ctx.prev === undefined ? '' : ctx.prev;
    cur = ctx.prevValue !== undefined ? ctx.prevValue : ctx.prev;
  } else {
    cur = ctx[root];
  }
  for (let i = 1; i < segs.length; i++) {
    if (cur === undefined || cur === null) return '';
    if (typeof cur === 'string') cur = tryParseJson(cur);
    if (cur === undefined || cur === null || typeof cur !== 'object' || typeof cur === 'string') return '';
    cur = cur[segs[i]];
  }
  if (cur === undefined) return '';
  return cur;
}

function render(text, ctx) {
  if (typeof text !== 'string') return text;
  const only = ONLY_PLACEHOLDER.exec(text);
  if (only) return resolve(only[1], ctx);
  return text.replace(PLACEHOLDER, (match, expr) => {
    try {
      return stringify(resolve(expr, ctx));
    } catch (err) {
      if (err instanceof TemplateError) throw err;
      throw new TemplateError(err.message);
    }
  });
}

module.exports = { render, resolve, stringify, tryParseJson, TemplateError };
