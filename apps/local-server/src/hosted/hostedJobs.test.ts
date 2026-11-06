import type { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { Job } from '../../../../packages/shared/src';
import { setDefaultDb } from '../db/connection';
import { createJob, getJob, listRecoverableJobs } from '../db/jobs';
import { createTestPostgresDatabase } from '../db/postgres/testPostgresDatabase';
import type { WorkerController } from '../worker';
import { createHostedEventFeed, createHostedEventSink, pruneHostedEvents } from './hostedEvents';
import { createHostedJobRuntime } from './hostedJobs';

function fakeWorker() {
  const queued: string[] = [];
  const worker: WorkerController = {
    enqueueJob: (job: Job) => void queued.push(job.id),
    cancelQueuedOrRunningJob: () => null,
    getWorkerStatus: () => ({}) as ReturnType<WorkerController['getWorkerStatus']>,
    resetWorkerState: async () => undefined,
    shutdown: async () => undefined,
    whenIdle: async () => undefined,
    trackedJobIds: () => [...queued],
  };
  return { worker, queued };
}

// A worker whose jobs run until the test finishes them.
function heldWorker() {
  const queued: string[] = [];
  let idle: (() => void) | null = null;
  const worker: WorkerController = {
    enqueueJob: (job: Job) => void queued.push(job.id),
    cancelQueuedOrRunningJob: () => null,
    getWorkerStatus: () => ({}) as ReturnType<WorkerController['getWorkerStatus']>,
    resetWorkerState: async () => undefined,
    shutdown: async () => undefined,
    whenIdle: () => new Promise<void>((resolve) => (idle = resolve)),
    trackedJobIds: () => [...queued],
  };
  // Ends the jobs once the instance is waiting on them.
  const finish = async () => {
    await vi.waitFor(() => expect(idle).not.toBeNull());
    const resolve = idle!;
    idle = null;
    resolve();
  };
  return { worker, queued, finish };
}

describe('hosted job leases', () => {
  let database: Database;

  beforeAll(() => {
    database = createTestPostgresDatabase();
    setDefaultDb(database);
  }, 60_000);

  afterAll(() => {
    setDefaultDb(null);
    database?.close();
  });

  it('runs a job on one instance only and adopts it once the lease lapses', async () => {
    const pending: Promise<unknown>[] = [];
    const waitUntil = (promise: Promise<unknown>) => void pending.push(promise);
    const first = fakeWorker();
    const second = fakeWorker();
    const runtimeA = createHostedJobRuntime({
      database: () => database,
      worker: first.worker,
      waitUntil,
      listRecoverableJobs,
    });
    const runtimeB = createHostedJobRuntime({
      database: () => database,
      worker: second.worker,
      waitUntil,
      listRecoverableJobs,
    });

    const job = createJob({ kind: 'image_generate', prompt: 'leased', providerId: 'chatgpt' });
    runtimeA.worker.enqueueJob(job);
    runtimeB.worker.enqueueJob(job);
    await Promise.all(pending.splice(0));
    expect(first.queued).toEqual([job.id]);
    expect(second.queued).toEqual([]);

    // Instance A disappears: its lease lapses and the job looks stale to the sweeper.
    database
      .query('UPDATE job_leases SET expires_at = ? WHERE job_id = ?')
      .run('2000-01-01T00:00:00.000Z', job.id);
    database
      .query('UPDATE jobs SET updated_at = ? WHERE id = ?')
      .run('2000-01-01T00:00:00.000Z', job.id);
    expect(runtimeB.sweep().adopted).toBe(1);
    await Promise.all(pending.splice(0));
    expect(second.queued).toEqual([job.id]);
    expect(getJob(job.id)?.status).toBe('queued');
  });

  it('spreads the queue: an instance holds one job and takes the next when it finishes', async () => {
    database
      .query("UPDATE jobs SET status = 'cancelled' WHERE status IN ('queued', 'running')")
      .run();
    const pending: Promise<unknown>[] = [];
    const waitUntil = (promise: Promise<unknown>) => void pending.push(promise);
    const first = heldWorker();
    const second = heldWorker();
    const options = { database: () => database, waitUntil, listRecoverableJobs };
    const runtimeA = createHostedJobRuntime({ ...options, worker: first.worker });
    const runtimeB = createHostedJobRuntime({ ...options, worker: second.worker });

    const jobs = ['one', 'two', 'three'].map((prompt) =>
      createJob({ kind: 'image_generate', prompt, providerId: 'chatgpt' }),
    );
    for (const job of jobs) runtimeA.worker.enqueueJob(job);
    await vi.waitFor(() => expect(first.queued).toEqual([jobs[0].id]));
    // The others wait, queued and unleased, for an instance with room.
    expect(runtimeB.takeQueued()).toBe(1);
    await vi.waitFor(() => expect(second.queued).toEqual([jobs[1].id]));

    // The first job finishes on A, which then takes the third.
    database.query("UPDATE jobs SET status = 'completed' WHERE id = ?").run(jobs[0].id);
    await first.finish();
    await vi.waitFor(() => expect(first.queued).toEqual([jobs[0].id, jobs[2].id]));
    expect(second.queued).toEqual([jobs[1].id]);
  });

  it('takes no new job late in its 15 minutes, leaving it for a fresh instance', async () => {
    database
      .query("UPDATE jobs SET status = 'cancelled' WHERE status IN ('queued', 'running')")
      .run();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const pending: Promise<unknown>[] = [];
      const waitUntil = (promise: Promise<unknown>) => void pending.push(promise);
      const busy = heldWorker();
      const fresh = heldWorker();
      const options = { database: () => database, waitUntil, listRecoverableJobs };
      const runtimeA = createHostedJobRuntime({ ...options, worker: busy.worker });
      const runtimeB = createHostedJobRuntime({ ...options, worker: fresh.worker });

      const early = createJob({ kind: 'image_generate', prompt: 'early', providerId: 'chatgpt' });
      const late = createJob({ kind: 'image_generate', prompt: 'late', providerId: 'chatgpt' });
      runtimeA.worker.enqueueJob(early);
      await vi.waitFor(() => expect(busy.queued).toEqual([early.id]));

      // Eleven minutes on, the first job ends: too late for A to start another.
      vi.setSystemTime(Date.now() + 11 * 60 * 1000);
      database.query("UPDATE jobs SET status = 'completed' WHERE id = ?").run(early.id);
      await busy.finish();
      await Promise.all(pending.splice(0));
      expect(busy.queued).toEqual([early.id]);
      expect(runtimeB.takeQueued()).toBe(1);
      await vi.waitFor(() => expect(fresh.queued).toEqual([late.id]));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('hosted events', () => {
  let database: Database;

  beforeAll(() => {
    database = createTestPostgresDatabase();
  }, 60_000);

  afterAll(() => database?.close());

  it('orders events across instances and delivers them to every feed', async () => {
    vi.useFakeTimers();
    try {
      const sinkA = createHostedEventSink(() => database);
      const sinkB = createHostedEventSink(() => database);
      const feed = createHostedEventFeed(() => database, sinkB);
      const received: Array<{ type: string; revision?: number }> = [];
      const unsubscribe = feed.subscribe((event) => received.push(event));

      const first = sinkA.append({
        type: 'job.created',
        payload: { id: 1 },
        createdAt: '2026-01-01T00:00:00Z',
      });
      const second = sinkB.append({
        type: 'job.completed',
        payload: { id: 1 },
        createdAt: '2026-01-01T00:00:01Z',
      });
      expect(second).toBeGreaterThan(first);
      expect(sinkA.currentRevision()).toBe(second);

      await vi.advanceTimersByTimeAsync(1_100);
      expect(received.map((event) => event.type)).toEqual(['job.created', 'job.completed']);
      unsubscribe();

      pruneHostedEvents(database, Date.parse('2026-01-01T02:00:00Z'));
      expect(database.query('SELECT COUNT(*) AS n FROM studio_events').get()).toEqual({ n: 0 });
    } finally {
      vi.useRealTimers();
    }
  });
});
