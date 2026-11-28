interface QueuedJob {
  priority: boolean;
  concurrency: number;
  run: () => void;
}

export interface TranslationScheduler {
  run(key: string, concurrency: number, priority: boolean, task: () => Promise<string>): Promise<string>;
}

function clampConcurrency(value: number): number {
  if (!Number.isFinite(value)) return 2;
  return Math.max(1, Math.min(4, Math.floor(value)));
}

/**
 * Coordinates background translation requests across tabs with in-flight deduplication,
 * global concurrency capping, and priority scheduling for the active tab.
 */
export function createTranslationScheduler(): TranslationScheduler {
  const inflight = new Map<string, Promise<string>>();
  const highQueue: QueuedJob[] = [];
  const lowQueue: QueuedJob[] = [];
  let active = 0;

  const pump = (): void => {
    for (;;) {
      const next = highQueue[0] ?? lowQueue[0];
      if (!next) return;
      if (active >= clampConcurrency(next.concurrency)) return;
      const job = highQueue.length > 0 ? highQueue.shift()! : lowQueue.shift()!;
      active += 1;
      job.run();
    }
  };

  return {
    run(key, concurrency, priority, task) {
      const existing = inflight.get(key);
      if (existing) return existing;

      const limit = clampConcurrency(concurrency);
      const promise = new Promise<string>((resolve, reject) => {
        const execute = (): void => {
          void (async () => {
            try {
              const result = await task();
              inflight.delete(key);
              resolve(result);
            } catch (error) {
              inflight.delete(key);
              reject(error);
            } finally {
              active -= 1;
              pump();
            }
          })();
        };

        const queue = priority ? highQueue : lowQueue;
        queue.push({ priority, concurrency: limit, run: execute });
        pump();
      });

      inflight.set(key, promise);
      return promise;
    },
  };
}
