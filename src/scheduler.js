'use strict';

// Cron schedules. When a schedule fires, it only queues a run, so the worker owns all
// slow work and schedules keep firing while earlier runs are still busy.

const cron = require('node-cron');
const { workflowFromRow } = require('./db');

function createScheduler({ db, runService, logger = console }) {
  const jobs = new Map();

  function stop() {
    for (const job of jobs.values()) {
      try { job.stop(); } catch { /* ignore */ }
    }
    jobs.clear();
  }

  function reload() {
    stop();
    const rows = db.all("SELECT * FROM workflows WHERE enabled = 1 AND trigger_type = 'schedule'");
    for (const row of rows) {
      const wf = workflowFromRow(row);
      if (!cron.validate(wf.cron)) continue;
      try {
        const job = cron.schedule(wf.cron, () => {
          const fresh = workflowFromRow(db.get('SELECT * FROM workflows WHERE id = ?', wf.id));
          if (!fresh || !fresh.enabled || fresh.triggerType !== 'schedule') return;
          try {
            runService.enqueueRun({ workflow: fresh, payload: { scheduledAt: new Date().toISOString() }, source: 'schedule', ownerId: fresh.ownerId });
          } catch (err) {
            logger.error(`Could not queue schedule for "${fresh.name}": ${err.message}`);
          }
        });
        jobs.set(wf.id, job);
      } catch (err) {
        logger.error(`Could not schedule "${wf.name}": ${err.message}`);
      }
    }
  }

  return { reload, stop };
}

module.exports = { createScheduler };
