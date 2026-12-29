#!/usr/bin/env node
'use strict';

// Small command line for automation-project. It only uses the HTTP API.

const fs = require('node:fs');
const path = require('node:path');

const HELP = `automate - command line for automation-project

Usage:
  automate [--url URL] [--token TOKEN] <command> [options]

Environment:
  AUTOMATE_URL    server address (default: http://localhost:3001)
  AUTOMATE_TOKEN  API key from the server (needed when AUTH_REQUIRED=1)

Commands:
  whoami                                   Show the account and server auth mode
  list                                     List workflows
  run <workflowId> [--payload '<json>']    Run a workflow now
  runs [workflowId] [--limit 20]           Show run history
  import <file.json|file.yaml>             Create a workflow from a file
  export <workflowId> [--format json|yaml] [-o out-file]
                                           Save a workflow as JSON or YAML
  replay <runId> [--from <stepIndex>]      Run again, starting at a step
  versions <workflowId>                    List saved versions
  restore <workflowId> <version>           Restore a saved version
  secrets list | set <NAME> <VALUE> | rm <NAME>
  help                                     Show this text
`;

function parseArgs(argv) {
  const args = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (['--url', '--token', '--payload', '--limit', '--from', '--format', '-o', '--output'].includes(a)) {
      opts[a.replace(/^--?/, '').replace(/^o$/, 'output')] = argv[++i];
    } else if (a === '--wait') {
      opts.wait = true;
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    } else {
      args.push(a);
    }
  }
  return { args, opts };
}

function pad(text, width) {
  const s = String(text ?? '');
  return s.length >= width ? s : s + ' '.repeat(width - s.length);
}

function printRun(run) {
  console.log(`${run.id}  ${run.status}  ${run.source}  ${run.startedAt || run.createdAt || ''}${run.durationMs != null ? `  ${run.durationMs} ms` : ''}`);
  if (run.error) console.log(`  error: ${run.error}`);
  for (const s of run.steps || []) {
    const indent = '  '.repeat((s.depth || 0) + 2);
    const tries = s.attempts > 1 ? `, ${s.attempts} attempts` : '';
    console.log(`${indent}[${s.status}] ${s.name} (${s.type}, ${s.ms} ms${tries})`);
    if (s.output) console.log(String(s.output).split('\n').map((line) => `${indent}  ${line}`).join('\n'));
  }
}

async function main() {
  const { args, opts } = parseArgs(process.argv.slice(2));
  const base = String(opts.url || process.env.AUTOMATE_URL || 'http://localhost:3001').replace(/\/+$/, '');
  const token = opts.token || process.env.AUTOMATE_TOKEN || '';
  const cmd = args[0];
  if (!cmd || cmd === 'help' || opts.help) {
    process.stdout.write(HELP);
    return;
  }

  async function request(method, apiPath, { body, contentType } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = contentType || 'application/json';
      payload = typeof body === 'string' ? body : JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(base + apiPath, { method, headers, body: payload });
    } catch (err) {
      throw new Error(`Cannot reach ${base} (${err.cause && err.cause.code ? err.cause.code : err.message})`, { cause: err });
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* not JSON */ }
    if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status} ${res.statusText}`);
    return { res, text, data };
  }

  if (cmd === 'whoami') {
    const st = (await request('GET', '/api/auth/status')).data;
    console.log(`server: ${base}`);
    console.log(`accounts: ${st.authEnabled ? 'on' : 'off (local admin)'}`);
    console.log(`user: ${st.user ? `${st.user.name} <${st.user.email}> (${st.user.role})` : 'not signed in'}`);
    if (!st.user && st.authEnabled) console.log('Set AUTOMATE_TOKEN or pass --token with an API key.');
    return;
  }

  if (cmd === 'list') {
    const list = (await request('GET', '/api/workflows')).data;
    if (!list.length) { console.log('No workflows yet.'); return; }
    console.log(`${pad('ID', 14)} ${pad('TRIGGER', 16)} ${pad('ENABLED', 8)} NAME`);
    for (const wf of list) {
      const trigger = wf.triggerType === 'schedule' ? `schedule ${wf.cron}` : wf.triggerType;
      console.log(`${pad(wf.id, 14)} ${pad(trigger, 16)} ${pad(wf.enabled ? 'yes' : 'no', 8)} ${wf.name}`);
    }
    return;
  }

  if (cmd === 'run') {
    const id = args[1];
    if (!id) throw new Error('Usage: automate run <workflowId> [--payload "<json>"]');
    let payload;
    if (opts.payload !== undefined) {
      try { payload = JSON.parse(opts.payload); } catch { throw new Error('--payload must be valid JSON'); }
    }
    const q = opts.wait === false ? '?wait=0' : '';
    const run = (await request('POST', `/api/workflows/${encodeURIComponent(id)}/run${q}`, { body: payload === undefined ? undefined : payload })).data;
    printRun(run);
    return;
  }

  if (cmd === 'runs') {
    const params = new URLSearchParams();
    if (args[1]) params.set('workflowId', args[1]);
    if (opts.limit) params.set('limit', opts.limit);
    const list = (await request('GET', `/api/runs${params.toString() ? `?${params}` : ''}`)).data;
    if (!list.length) { console.log('No runs yet.'); return; }
    for (const run of list) {
      console.log(`${pad(run.id, 18)} ${pad(run.status, 9)} ${pad(run.source, 9)} ${pad(run.workflowName, 24)} ${run.startedAt || run.createdAt || ''}`);
    }
    return;
  }

  if (cmd === 'import') {
    const file = args[1];
    if (!file) throw new Error('Usage: automate import <file.json|file.yaml>');
    const text = fs.readFileSync(path.resolve(file), 'utf8');
    const ext = path.extname(file).toLowerCase();
    const contentType = ext === '.yaml' || ext === '.yml' ? 'text/yaml' : 'application/json';
    const wf = (await request('POST', '/api/workflows/import', { body: text, contentType })).data;
    console.log(`Created workflow ${wf.id} "${wf.name}" (${wf.steps.length} step(s), trigger ${wf.triggerType}).`);
    return;
  }

  if (cmd === 'export') {
    const id = args[1];
    if (!id) throw new Error('Usage: automate export <workflowId> [--format json|yaml] [-o out-file]');
    const format = opts.format === 'yaml' || opts.format === 'yml' ? 'yaml' : 'json';
    const { text } = await request('GET', `/api/workflows/${encodeURIComponent(id)}/export?format=${format}`);
    if (opts.output) {
      fs.writeFileSync(path.resolve(opts.output), text.endsWith('\n') ? text : `${text}\n`);
      console.log(`Saved ${opts.output}`);
    } else {
      process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
    }
    return;
  }

  if (cmd === 'replay') {
    const id = args[1];
    if (!id) throw new Error('Usage: automate replay <runId> [--from <stepIndex>]');
    const body = opts.from !== undefined ? { fromStep: Number(opts.from) } : {};
    const run = (await request('POST', `/api/runs/${encodeURIComponent(id)}/replay`, { body })).data;
    printRun(run);
    return;
  }

  if (cmd === 'versions') {
    const id = args[1];
    if (!id) throw new Error('Usage: automate versions <workflowId>');
    const list = (await request('GET', `/api/workflows/${encodeURIComponent(id)}/versions`)).data;
    for (const v of list) console.log(`v${v.version}  ${v.createdAt}`);
    if (!list.length) console.log('No versions saved yet.');
    return;
  }

  if (cmd === 'restore') {
    const id = args[1];
    const version = args[2];
    if (!id || !version) throw new Error('Usage: automate restore <workflowId> <version>');
    const wf = (await request('POST', `/api/workflows/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/restore`, { body: {} })).data;
    console.log(`Restored "${wf.name}" from version ${version}; it is now version ${wf.version}.`);
    return;
  }

  if (cmd === 'secrets') {
    const sub = args[1];
    if (sub === 'list') {
      const list = (await request('GET', '/api/secrets')).data;
      if (!list.length) { console.log('No secrets saved yet.'); return; }
      for (const s of list) console.log(`${pad(s.name, 32)} updated ${s.updatedAt}`);
      return;
    }
    if (sub === 'set') {
      const name = args[2];
      const value = args[3];
      if (!name || value === undefined) throw new Error('Usage: automate secrets set <NAME> <VALUE>');
      const meta = (await request('PUT', `/api/secrets/${encodeURIComponent(name)}`, { body: { value } })).data;
      console.log(`Secret ${meta.name} saved.`);
      return;
    }
    if (sub === 'rm') {
      const name = args[2];
      if (!name) throw new Error('Usage: automate secrets rm <NAME>');
      await request('DELETE', `/api/secrets/${encodeURIComponent(name)}`);
      console.log(`Secret ${name} removed.`);
      return;
    }
    throw new Error('Usage: automate secrets list | set <NAME> <VALUE> | rm <NAME>');
  }

  throw new Error(`Unknown command "${cmd}". Run: automate help`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
