'use strict';

// Start the whole app inside one process for the desktop app.
// The server always listens on 127.0.0.1; port 0 asks the OS for a free port.

const fs = require('node:fs');
const { loadConfig } = require('./config');
const { openDatabase, migrateLegacyJson } = require('./db');
const { loadMasterKey } = require('./crypto');
const { createServices } = require('./services');
const { createApp } = require('./app');

async function startEmbedded({ dataDir, env = process.env } = {}) {
  process.umask(0o077);
  const config = loadConfig({ ...env, DATA_DIR: dataDir, HOST: '127.0.0.1', PORT: env.PORT || '0' });
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const db = openDatabase(config.dbFile);
  migrateLegacyJson(db, { legacyJsonFile: config.legacyJsonFile });
  const master = loadMasterKey({ envKey: config.masterKey, keyFile: config.masterKeyFile, dataDir: config.dataDir });
  const services = createServices({ db, config, masterKey: master.key });
  const app = createApp({ db, config, services });

  const server = await new Promise((resolve, reject) => {
    const s = app.listen(config.port, config.host, () => resolve(s));
    s.on('error', reject);
  });
  services.start();

  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;
  let stopped = false;

  async function stop() {
    if (stopped) return;
    stopped = true;
    try { await services.stop(); } catch { /* keep closing */ }
    await new Promise((resolve) => server.close(resolve));
    try { db.close(); } catch { /* keep closing */ }
  }

  return { url, port, config, stop };
}

module.exports = { startEmbedded };
