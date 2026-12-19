import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';

import type { Job } from '../../../../packages/shared/src';
import type { WorkerController } from '../worker';

// Hosted job execution (ADR 0023). Persistent Jobs stay the queue truth (ADR 0005). An instance
// leases a job when it takes it, renews the lease while the job is queued or running here, and
// keeps itself alive with waitUntil until its queue drains. Instances take queued jobs one at a
// time: when a job finishes here, on requests, and from the schedule trigger, which also picks up
// jobs whose lease lapsed, for example because their instance was evicted.

const LEASE_MS = 3 * 60 * 1000;
const HEARTBEAT_MS = 30 * 1000;
// Neon ends an instance's background work 15 minutes after the request that started it. An
// instance takes jobs only in the first 10, so the last one it starts still finishes there.
const CLAIM_WINDOW_MS = 10 * 60 * 1000;
// Jobs one instance holds at once. A provider runs one job at a time on an instance, so holding
// more only kept jobs from instances that could start them now: a sweep that took the whole
// queue ran it one image at a time and lost the job running when its 15 minutes ran out.
const LOCAL_SLOTS = 1;
// Jobs held across all instances, which keeps the provider at a few generations at a time.
const MAX_LEASED = 4;
// How often a request may look for queued jobs on this instance.
const TAKE_EVERY_MS = 5 * 1000;
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'needs_review']);

export interface HostedJobRuntimeOptions {
  database: () => Database;
  worker: WorkerController;
  waitUntil: (promise: Promise<unknown>) => void;
  /** Downloads the files a job reads before it runs on this instance. */
  prepareJob?: (job: Job) => Promise<void>;
  /** Uploads what the queue produced once it drains. */
  afterIdle?: () => Promise<unknown>;
  listRecoverableJobs: () => Job[];
  logger?: (
    level: 'info' | 'warn' | 'error',
    scope: string,
    message: string,
    jobId?: string,
  ) => void;
}

export function createHostedJobRuntime(options: HostedJobRuntimeOptions) {
  const owner = `instance-${randomUUID()}`;
  const owned = new Set<string>();
  // Jobs taken here whose files are still downloading, before the worker tracks them.
  const preparing = new Set<string>();
  const starting = new Set<Promise<void>>();
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let drain: Promise<void> | null = null;
  let busySince = 0;
  let tookAt = 0;

  const db = () => options.database();
  const expiry = () => new Date(Date.now() + LEASE_MS).toISOString();

  const claim = (jobId: string) =>
    db()
      .query(
        `INSERT INTO job_leases (job_id, owner, expires_at) VALUES (?, ?, ?)
         ON CONFLICT (job_id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
         WHERE job_leases.owner = ? OR job_leases.expires_at < ?`,
      )
      .run(jobId, owner, expiry(), owner, new Date().toISOString()).changes === 1;

  const release = (jobId: string) => {
    owned.delete(jobId);
    db().query('DELETE FROM job_leases WHERE job_id = ? AND owner = ?').run(jobId, owner);
  };

  const statusOf = (jobId: string) =>
    (db().query('SELECT status FROM jobs WHERE id = ?').get(jobId) as { status: string } | null)
      ?.status ?? null;

  const leasedJobIds = () =>
    new Set(
      (
        db()
          .query('SELECT job_id FROM job_leases WHERE expires_at >= ?')
          .all(new Date().toISOString()) as Array<{ job_id: string }>
      ).map((row) => row.job_id),
    );

  // Lets go of jobs that finished here or were cancelled from another instance.
  const releaseFinished = () => {
    for (const jobId of [...owned]) {
      const status = statusOf(jobId);
      if (status && !TERMINAL.has(status)) continue;
      const tracked = options.worker.trackedJobIds?.().includes(jobId) ?? false;
      if (tracked && status && status !== 'completed') {
        options.worker.cancelQueuedOrRunningJob(jobId);
      }
      release(jobId);
    }
  };

  const beat = () => {
    releaseFinished();
    for (const jobId of [...owned]) {
      const tracked = options.worker.trackedJobIds?.().includes(jobId) ?? false;
      if (!tracked && !preparing.has(jobId)) {
        release(jobId);
        continue;
      }
      db()
        .query('UPDATE job_leases SET expires_at = ? WHERE job_id = ? AND owner = ?')
        .run(expiry(), jobId, owner);
    }
  };

  // How many more jobs this instance may take now: free slots, room under the cap across
  // instances, and time left to finish them.
  const room = (leased: Set<string>) => {
    if (drain && Date.now() - busySince > CLAIM_WINDOW_MS) return 0;
    return Math.max(0, Math.min(LOCAL_SLOTS - owned.size, MAX_LEASED - leased.size));
  };

  const keepAlive = () => {
    if (drain) return;
    busySince = Date.now();
    heartbeat = setInterval(() => {
      try {
        beat();
      } catch (error) {
        options.logger?.('warn', 'hosted', `Lease heartbeat failed: ${String(error)}`);
      }
    }, HEARTBEAT_MS);
    drain = (async () => {
      try {
        // Each time the queue here empties, take the next queued job while there is time.
        for (;;) {
          await Promise.all(starting);
          await (options.worker.whenIdle?.() ?? Promise.resolve());
          if (starting.size > 0) continue;
          if (take() === 0) break;
        }
        await options.afterIdle?.();
      } finally {
        if (heartbeat) clearInterval(heartbeat);
        heartbeat = null;
        for (const jobId of [...owned]) release(jobId);
        drain = null;
      }
    })();
    options.waitUntil(drain);
  };

  // Runs a job this instance has just leased.
  const start = (job: Job) => {
    owned.add(job.id);
    preparing.add(job.id);
    const run = (async () => {
      try {
        await options.prepareJob?.(job);
      } catch (error) {
        options.logger?.('warn', 'hosted', `Preparing job files failed: ${String(error)}`, job.id);
      }
      options.worker.enqueueJob(job);
      preparing.delete(job.id);
      keepAlive();
    })();
    starting.add(run);
    void run.finally(() => starting.delete(run));
    options.waitUntil(run);
  };

  // A new job runs here when this instance has room; otherwise it waits, queued, for one that does.
  const enqueue = (job: Job) => {
    releaseFinished();
    if (room(leasedJobIds()) < 1 || !claim(job.id)) return false;
    start(job);
    return true;
  };

  /** Takes the oldest jobs no instance holds, as many as this one has room for. */
  const take = () => {
    releaseFinished();
    const leased = leasedJobIds();
    let free = room(leased);
    let taken = 0;
    if (free < 1) return 0;
    for (const job of options.listRecoverableJobs()) {
      if (free < 1) break;
      if (leased.has(job.id) || owned.has(job.id) || !claim(job.id)) continue;
      start(job);
      free -= 1;
      taken += 1;
    }
    return taken;
  };

  /** Wraps the worker so every enqueue leases the job and keeps this instance alive. */
  const worker: WorkerController = {
    ...options.worker,
    enqueueJob(job) {
      enqueue(job);
    },
  };

  /** Called by the schedule trigger: take queued jobs, and running ones nobody holds a lease for. */
  const sweep = () => {
    const adopted = take();
    db().query('DELETE FROM job_leases WHERE expires_at < ?').run(new Date().toISOString());
    if (adopted > 0) options.logger?.('info', 'hosted', `Sweeper adopted ${adopted} job(s).`);
    return { adopted };
  };

  /** Called on requests: take a queued job when this instance has room, at most every few seconds. */
  const takeQueued = () => {
    if (Date.now() - tookAt < TAKE_EVERY_MS) return 0;
    tookAt = Date.now();
    return take();
  };

  return { owner, worker, sweep, takeQueued };
}
