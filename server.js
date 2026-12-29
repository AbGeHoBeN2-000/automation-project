'use strict';

// New files (database, WAL files, master key) are readable by the server user only.
process.umask(0o077);

const { loadConfig } = require('./src/config');
const { openDatabase, migrateLegacyJson } = require('./src/db');
const { loadMasterKey } = require('./src/crypto');
const { createServices } = require('./src/services');
const { createApp } = require('./src/app');

const config = loadConfig();
const db = openDatabase(config.dbFile);
migrateLegacyJson(db, { legacyJsonFile: config.legacyJsonFile });

const master = loadMasterKey({ envKey: config.masterKey, keyFile: config.masterKeyFile, dataDir: config.dataDir });
if (master.source === 'generated') {
  console.log(`New secret key saved to ${config.masterKeyFile}. Keep this file (or set MASTER_KEY) to read your saved secrets later.`);
}

const services = createServices({ db, config, masterKey: master.key });
const app = createApp({ db, config, services });

const server = app.listen(config.port, config.host, () => {
  console.log(`${require('./package.json').name} running on http://localhost:${config.port}`);
  if (!config.authRequired) console.log('Auth is off (AUTH_REQUIRED is not set): one local admin user, for use on your own machine.');
  if (!config.allowPrivateNetworks) console.log('Private and local network addresses are blocked for outgoing steps (set ALLOW_PRIVATE_NETWORKS=1 to allow them).');
  services.start();
});

let closing = false;
function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`\n${signal} received: stopping.`);
  const force = setTimeout(() => process.exit(0), 4000);
  if (force.unref) force.unref();
  Promise.resolve(services.stop())
    .catch(() => {})
    .then(() => server.close(() => {
      try { db.close(); } catch { /* ignore */ }
      process.exit(0);
    }));
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
