'use strict';

// Persistent job queue on the SQLite jobs table.
// - Jobs survive a restart. Jobs left in "running" for too long are put back to "queued".
// - A job that throws is retried with a growing delay, then marked "dead" (dead-letter queue).

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const STALE_MS = 5 * 60 * 1000;

class JobQueue extends EventEmitter {
  constructor({ db, handler, concurrency = 2, pollMs = 200, logger = console }) {
    super();
    this.db = db;
    this.handler = handler;
    this.concurrency = Math.max(1, concurrency);
    this.pollMs = pollMs;
    this.logger = logger;
    this.active = new Set();
    this.timer = null;
    this.stopped = true;
    this.draining = false;
  }

  start() {
    this.stopped = false;
    this.recoverStale();
    this.timer = setInterval(() => this.kick(), this.pollMs);
    if (this.timer.unref) this.timer.unref();
    this.kick();
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    const t0 = Date.now();
    while (this.active.size && Date.now() - t0 < 5000) await sleep(25);
  }

  recoverStale() {
    const cutoff = new Date(Date.now() - STALE_MS).toISOString();
    const rows = this.db.all("SELECT id FROM jobs WHERE status = 'running' AND (locked_at IS NULL OR locked_at < ?)", cutoff);
    for (const r of rows) this.db.run("UPDATE jobs SET status = 'queued', locked_at = NULL, updated_at = ? WHERE id = ?", nowIso(), r.id);
    if (rows.length) this.logger.log(`Recovered ${rows.length} interrupted job(s) from the queue.`);
    return rows.length;
  }

  enqueue(type, payload, { runAt, maxAttempts = 3 } = {}) {
    const id = crypto.randomBytes(8).toString('hex');
    const now = nowIso();
    const at = runAt ? new Date(runAt).toISOString() : now;
    this.db.run(
      'INSERT INTO jobs (id, type, payload, status, run_at, attempts, max_attempts, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
      id, type, JSON.stringify(payload ?? null), 'queued', at, 0, maxAttempts, now, now
    );
    setImmediate(() => this.kick());
    return id;
  }

  kick() {
    if (this.stopped || this.draining) return;
    this.draining = true;
    try {
      while (this.active.size < this.concurrency) {
        const job = this.claim();
        if (!job) break;
        this.runJob(job);
      }
    } finally {
      this.draining = false;
    }
  }

  claim() {
    try {
      this.db.exec('BEGIN IMMEDIATE');
      const row = this.db.get("SELECT * FROM jobs WHERE status = 'queued' AND run_at <= ? ORDER BY run_at ASC, created_at ASC LIMIT 1", nowIso());
      if (!row) {
        this.db.exec('COMMIT');
        return null;
      }
      const now = nowIso();
      this.db.run("UPDATE jobs SET status = 'running', attempts = attempts + 1, locked_at = ?, updated_at = ? WHERE id = ?", now, now, row.id);
      this.db.exec('COMMIT');
      row.attempts += 1;
      return row;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      this.logger.error(`Queue claim failed: ${err.message}`);
      return null;
    }
  }

  runJob(job) {
    this.active.add(job.id);
    let payload = null;
    try { payload = job.payload ? JSON.parse(job.payload) : null; } catch { /* keep null */ }
    Promise.resolve()
      .then(() => this.handler(job, payload))
      .then(() => {
        this.db.run("UPDATE jobs SET status = 'done', locked_at = NULL, last_error = NULL, updated_at = ? WHERE id = ?", nowIso(), job.id);
      })
      .catch((err) => {
        const msg = String((err && err.message) || err).slice(0, 2000);
        if (job.attempts >= job.max_attempts) {
          this.db.run("UPDATE jobs SET status = 'dead', locked_at = NULL, last_error = ?, updated_at = ? WHERE id = ?", msg, nowIso(), job.id);
          this.emit('dead', job.id);
        } else {
          const delay = Math.min(60000, 1000 * 2 ** (job.attempts - 1));
          this.db.run(
            "UPDATE jobs SET status = 'queued', locked_at = NULL, last_error = ?, run_at = ?, updated_at = ? WHERE id = ?",
            msg, new Date(Date.now() + delay).toISOString(), nowIso(), job.id
          );
        }
      })
      .finally(() => {
        this.active.delete(job.id);
        this.emit('settled', job.id);
        setImmediate(() => this.kick());
      });
  }
}

module.exports = { JobQueue };
