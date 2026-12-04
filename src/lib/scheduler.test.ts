import { describe, expect, it, vi } from 'vitest';
import { createTranslationScheduler } from './scheduler';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createTranslationScheduler', () => {
  it('enforces the concurrency limit across concurrent callers', async () => {
    const scheduler = createTranslationScheduler();
    let running = 0;
    let peak = 0;
    const gates = [deferred<string>(), deferred<string>(), deferred<string>(), deferred<string>()];

    const tasks = gates.map((gate, index) =>
      scheduler.run(`k${index}`, 2, true, async () => {
        running += 1;
        peak = Math.max(peak, running);
        const value = await gate.promise;
        running -= 1;
        return value;
      }),
    );

    await Promise.resolve();
    expect(running).toBe(2);
    expect(peak).toBe(2);

    gates[0]!.resolve('a');
    gates[1]!.resolve('b');
    await Promise.resolve();
    await Promise.resolve();
    expect(running).toBe(2);
    expect(peak).toBe(2);

    gates[2]!.resolve('c');
    gates[3]!.resolve('d');
    expect(await Promise.all(tasks)).toEqual(['a', 'b', 'c', 'd']);
    expect(running).toBe(0);
  });

  it('runs up to 16 requests in parallel when the setting allows it', async () => {
    const scheduler = createTranslationScheduler();
    let running = 0;
    let peak = 0;
    const gates = Array.from({ length: 16 }, () => deferred<string>());

    const tasks = gates.map((gate, index) =>
      scheduler.run(`wide${index}`, 16, true, async () => {
        running += 1;
        peak = Math.max(peak, running);
        const value = await gate.promise;
        running -= 1;
        return value;
      }),
    );

    await Promise.resolve();
    expect(running).toBe(16);
    expect(peak).toBe(16);

    for (const gate of gates) gate.resolve('ok');
    expect(await Promise.all(tasks)).toEqual(Array.from({ length: 16 }, () => 'ok'));
    expect(running).toBe(0);
  });

  it('deduplicates concurrent requests with the same key', async () => {
    const scheduler = createTranslationScheduler();
    const gate = deferred<string>();
    const spy = vi.fn(() => gate.promise);

    const first = scheduler.run('same-key', 2, true, spy);
    const second = scheduler.run('same-key', 2, false, spy);
    expect(first).toBe(second);
    expect(spy).toHaveBeenCalledTimes(1);

    gate.resolve('translated');
    expect(await Promise.all([first, second])).toEqual(['translated', 'translated']);
  });

  it('does not poison future retries when an in-flight request fails', async () => {
    const scheduler = createTranslationScheduler();
    let attempt = 0;

    await expect(
      scheduler.run('flaky', 2, true, async () => {
        attempt += 1;
        throw new Error('temporary error');
      }),
    ).rejects.toThrow('temporary error');

    const retried = await scheduler.run('flaky', 2, true, async () => {
      attempt += 1;
      return 'recovered';
    });
    expect(retried).toBe('recovered');
    expect(attempt).toBe(2);
  });

  it('runs priority tasks ahead of queued non-priority tasks', async () => {
    const scheduler = createTranslationScheduler();
    const order: string[] = [];
    const blocker = deferred<string>();

    const first = scheduler.run('active', 1, true, async () => {
      order.push('active');
      return blocker.promise;
    });
    const low1 = scheduler.run('low1', 1, false, async () => {
      order.push('low1');
      return 'low1';
    });
    const low2 = scheduler.run('low2', 1, false, async () => {
      order.push('low2');
      return 'low2';
    });
    const high = scheduler.run('high', 1, true, async () => {
      order.push('high');
      return 'high';
    });

    blocker.resolve('active');
    await Promise.all([first, low1, low2, high]);
    expect(order).toEqual(['active', 'high', 'low1', 'low2']);
  });
});
