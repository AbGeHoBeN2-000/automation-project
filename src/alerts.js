'use strict';

// Failure alerts: webhook (raw JSON), Slack, Discord or Telegram.
// One message per channel, with a cooldown per workflow and channel so a broken
// workflow does not spam the room. Channel URLs may use {{secrets.NAME}}.

const { render } = require('./templates');
const { fetchSafe } = require('./ssrf');
const { maskText } = require('./crypto');

const nowIso = () => new Date().toISOString();

async function sendFailureAlerts({ db, workflow, run, secrets = {}, allowPrivate = false, force = false }) {
  const notify = workflow.notify || {};
  const channels = Array.isArray(notify.channels) ? notify.channels : [];
  const results = [];
  if (!channels.length) return results;
  const secretValues = Object.values(secrets || {});
  const cooldownMs = Math.max(0, Number(notify.cooldownSec ?? 300)) * 1000;
  const text = maskText(
    `[automation-project] Workflow "${workflow.name}" ${run.status}. Run ${run.id} (${run.source}): ${run.error || 'step failed'}`,
    secretValues
  ).slice(0, 1500);
  const ctx = { payload: run.payload === undefined ? null : run.payload, prev: '', steps: [], secrets };

  for (let i = 0; i < channels.length; i++) {
    const ch = channels[i];
    if (!force && cooldownMs > 0) {
      const last = db.get('SELECT sent_at FROM alert_log WHERE workflow_id = ? AND channel = ? ORDER BY sent_at DESC LIMIT 1', workflow.id, i);
      if (last && Date.now() - Date.parse(last.sent_at) < cooldownMs) {
        results.push({ channel: i, type: ch.type, skipped: 'cooldown' });
        continue;
      }
    }
    let ok = 0;
    let errText = null;
    let status = null;
    try {
      const url = String(render(ch.url, ctx));
      let body;
      if (ch.type === 'slack') body = { text };
      else if (ch.type === 'discord') body = { content: text };
      else if (ch.type === 'telegram') body = { chat_id: String(render(ch.chatId || '', ctx)), text };
      else {
        body = {
          event: 'run.failed',
          text,
          workflow: { id: workflow.id, name: workflow.name },
          run: { id: run.id, workflowId: workflow.id, source: run.source, status: run.status, error: run.error || null, startedAt: run.startedAt || null, finishedAt: run.finishedAt || null },
        };
      }
      const res = await fetchSafe(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      }, { allowPrivate });
      status = res.status;
      ok = res.ok ? 1 : 0;
      if (!res.ok) errText = `HTTP ${res.status}`;
      try { await res.body?.cancel(); } catch { /* ignore */ }
    } catch (err) {
      errText = maskText(String((err && err.message) || err), secretValues).slice(0, 500);
    }
    db.run('INSERT INTO alert_log (workflow_id, channel, sent_at, ok, error) VALUES (?,?,?,?,?)', workflow.id, i, nowIso(), ok, errText);
    results.push({ channel: i, type: ch.type, ok: !!ok, status, error: errText || undefined });
  }
  return results;
}

module.exports = { sendFailureAlerts };
