'use strict';

const { EventEmitter } = require('node:events');
const { JobQueue } = require('./queue');
const { createSecretStore } = require('./secrets');
const { createRunService } = require('./runs');
const { createScheduler } = require('./scheduler');
const { sendFailureAlerts } = require('./alerts');

function createServices({ db, config, masterKey, logger = console }) {
  const bus = new EventEmitter();
  const secrets = createSecretStore({ db, masterKey });
  let queue = null;

  const runs = createRunService({
    db,
    config,
    bus,
    secrets,
    logger,
    enqueue: (payload) => queue.enqueue('run', payload, { maxAttempts: 3 }),
    sendAlerts: ({ workflow, run, force = false }) => sendFailureAlerts({
      db,
      workflow,
      run,
      secrets: secrets.getMap(workflow.ownerId),
      allowPrivate: config.allowPrivateNetworks,
      force,
      logger,
    }),
  });

  queue = new JobQueue({
    db,
    logger,
    concurrency: config.workerConcurrency,
    pollMs: config.workerPollMs,
    handler: async (job, payload) => {
      if (job.type === 'run') return runs.processRun(payload && payload.runId);
      throw new Error(`Unknown job type "${job.type}"`);
    },
  });

  const scheduler = createScheduler({ db, runService: runs, logger });

  return {
    bus,
    secrets,
    runs,
    queue,
    scheduler,
    start() {
      scheduler.reload();
      queue.start();
      logger.log(`Queue worker: ${config.workerConcurrency} slot(s), data in ${config.dbFile}`);
    },
    async stop() {
      scheduler.stop();
      await queue.stop();
    },
  };
}

module.exports = { createServices };
