'use strict';

// Export and import of workflows as JSON or YAML, so they can be reviewed in Git.
// Secrets are never exported: only secret names (webhook auth, {{secrets.NAME}}, alert URLs) stay.

const YAML = require('yaml');

const EXPORT_VERSION = 1;

function exportWorkflow(wf) {
  return {
    schemaVersion: EXPORT_VERSION,
    name: wf.name,
    triggerType: wf.triggerType,
    cron: wf.cron || '',
    enabled: wf.enabled !== false,
    steps: wf.steps || [],
    webhookAuth: wf.webhookAuth || { mode: 'none' },
    notify: wf.notify || { onFailure: false, cooldownSec: 300, channels: [] },
  };
}

function toYaml(doc) {
  return YAML.stringify(doc, { lineWidth: 0 });
}

function parseDocument(text) {
  try {
    return YAML.parse(String(text));
  } catch (err) {
    throw new Error(`The file is not valid YAML or JSON: ${err.message}`, { cause: err });
  }
}

function checkExportDoc(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('A workflow file must be an object with name and steps');
  if (doc.schemaVersion !== undefined && doc.schemaVersion !== EXPORT_VERSION) {
    throw new Error(`Unsupported schemaVersion ${JSON.stringify(doc.schemaVersion)} (this server reads version ${EXPORT_VERSION})`);
  }
  return doc;
}

module.exports = { exportWorkflow, toYaml, parseDocument, checkExportDoc, EXPORT_VERSION };
