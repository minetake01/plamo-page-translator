import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function createStorageMock(initial: Record<string, unknown> = {}) {
  const store: Record<string, unknown> = { ...initial };
  const get = vi.fn(async (key: string) => ({ [key]: store[key] }));
  const set = vi.fn(async (items: Record<string, unknown>) => {
    Object.assign(store, items);
  });
  const remove = vi.fn(async (key: string) => {
    delete store[key];
  });
  return { store, get, set, remove };
}

describe('translation cache', () => {
  let storage: ReturnType<typeof createStorageMock>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    storage = createStorageMock();
    (globalThis as unknown as { browser: unknown }).browser = {
      storage: { local: storage },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as unknown as { browser?: unknown }).browser;
  });

  it('coalesces multiple cacheSet calls into one storage write after debounce', async () => {
    const { cacheGet, cacheSet } = await import('./cache');
    await cacheSet('a', '1');
    await cacheSet('b', '2');
    await cacheSet('c', '3');

    expect(storage.set).not.toHaveBeenCalled();
    expect(await cacheGet('a')).toBe('1');
    expect(await cacheGet('b')).toBe('2');
    expect(await cacheGet('c')).toBe('3');

    await vi.advanceTimersByTimeAsync(1_500);
    expect(storage.set).toHaveBeenCalledTimes(1);
    expect(storage.store['plamo-translation-cache']).toEqual({ a: '1', b: '2', c: '3' });
  });

  it('flushes immediately when the batch threshold is reached', async () => {
    const { cacheSet } = await import('./cache');
    for (let i = 0; i < 24; i += 1) {
      await cacheSet(`k${i}`, `v${i}`);
    }
    expect(storage.set).not.toHaveBeenCalled();

    await cacheSet('k24', 'v24');
    expect(storage.set).toHaveBeenCalledTimes(1);
  });

  it('refreshes LRU order on cacheGet before evicting at the 1000-entry limit', async () => {
    const { cacheGet, cacheSet, flushCache } = await import('./cache');
    for (let i = 0; i < 1_000; i += 1) {
      await cacheSet(`k${i}`, `v${i}`);
    }
    expect(await cacheGet('k0')).toBe('v0');

    await cacheSet('k1000', 'v1000');
    await flushCache();

    expect(await cacheGet('k0')).toBe('v0');
    expect(await cacheGet('k1')).toBeUndefined();
    expect(await cacheGet('k1000')).toBe('v1000');
  });

  it('cancels pending writes and clears storage on clearCache', async () => {
    const { cacheGet, cacheSet, clearCache } = await import('./cache');
    await cacheSet('a', '1');
    await clearCache();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(storage.set).not.toHaveBeenCalled();
    expect(storage.remove).toHaveBeenCalledWith('plamo-translation-cache');
    expect(await cacheGet('a')).toBeUndefined();
  });
});
