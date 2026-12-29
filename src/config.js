'use strict';

const path = require('node:path');

function intEnv(env, name, def, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return def;
  return n;
}

function boolEnv(env, name, def) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  return !/^(0|false|no|off)$/i.test(String(raw).trim());
}

function loadConfig(env = process.env) {
  const root = path.join(__dirname, '..');
  const dataDir = path.resolve(env.DATA_DIR || path.join(root, 'data'));
  return {
    root,
    dataDir,
    dbFile: path.join(dataDir, 'app.db'),
    legacyJsonFile: path.join(dataDir, 'db.json'),
    publicDir: path.join(root, 'public'),
    port: intEnv(env, 'PORT', 3001, 0, 65535),
    host: env.HOST || '127.0.0.1',
    masterKey: env.MASTER_KEY || '',
    masterKeyFile: env.MASTER_KEY_FILE || path.join(dataDir, 'master.key'),
    allowPrivateNetworks: boolEnv(env, 'ALLOW_PRIVATE_NETWORKS', false),
    authRequired: boolEnv(env, 'AUTH_REQUIRED', false),
    publicBaseUrl: String(env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
    workerConcurrency: intEnv(env, 'WORKER_CONCURRENCY', 2, 1, 16),
    workerPollMs: intEnv(env, 'WORKER_POLL_MS', 200, 10, 5000),
    runWaitMs: intEnv(env, 'RUN_WAIT_MS', 30000, 50, 300000),
    maxRunsPerWorkflow: intEnv(env, 'MAX_RUNS_PER_WORKFLOW', 200, 1, 100000),
    maxResponseBytes: intEnv(env, 'MAX_RESPONSE_BYTES', 262144, 1024, 10 * 1024 * 1024),
    maxPayloadBytes: intEnv(env, 'MAX_PAYLOAD_BYTES', 262144, 1024, 10 * 1024 * 1024),
    httpTimeoutMs: intEnv(env, 'HTTP_TIMEOUT_MS', 15000, 50, 60000),
    sessionDays: intEnv(env, 'SESSION_DAYS', 7, 1, 90),
    loginMaxAttempts: intEnv(env, 'LOGIN_MAX_ATTEMPTS', 5, 1, 100),
    loginMaxIpAttempts: intEnv(env, 'LOGIN_MAX_IP_ATTEMPTS', 20, 1, 1000),
    loginWindowSeconds: intEnv(env, 'LOGIN_WINDOW_SECONDS', 900, 1, 86400),
    apiRateLimit: intEnv(env, 'API_RATE_LIMIT', 600, 1, 1000000),
    hookRateLimit: intEnv(env, 'HOOK_RATE_LIMIT', 120, 1, 1000000),
    rateLimitWindowSeconds: intEnv(env, 'RATE_LIMIT_WINDOW_SECONDS', 60, 1, 3600),
  };
}

module.exports = { loadConfig, intEnv, boolEnv };
