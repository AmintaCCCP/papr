import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

function loadOfflineCacheModule() {
  const code = readFileSync("src-tauri/mobile-web/offline-cache.js", "utf8");
  const sandbox: Record<string, unknown> = {
    globalThis: {},
    Date,
    Promise,
    Number,
    Array,
    String,
    Boolean,
    Error,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  return sandbox.PaprOfflineCache as {
    createOfflineCache: (opts?: Record<string, unknown>) => {
      isAvailable: () => boolean;
      putArticle: (
        id: number,
        detail: Record<string, unknown>,
        highlights?: unknown[],
      ) => Promise<boolean>;
      getArticle: (id: number) => Promise<{
        id: number;
        detail: Record<string, unknown>;
        highlights: unknown[];
      } | null>;
      listCachedArticleIds: () => Promise<number[]>;
      listCachedArticles: (limit?: number) => Promise<unknown[]>;
      putList: (key: string, items: unknown[]) => Promise<boolean>;
      getList: (key: string) => Promise<{ items: unknown[] } | null>;
      putMeta: (key: string, value: unknown) => Promise<boolean>;
      getMeta: (key: string) => Promise<Record<string, unknown> | null>;
    };
  };
}

const offlineCacheModule = loadOfflineCacheModule();

interface MockStore {
  data: Map<string | number, unknown>;
  keyPath: string;
}

function createMockIndexedDb() {
  const stores = new Map<string, MockStore>();

  function makeReq<T>(executor: () => T) {
    const req: {
      result?: T;
      error?: unknown;
      onsuccess: ((ev?: unknown) => void) | null;
      onerror: ((ev?: unknown) => void) | null;
    } = {
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.({});
      } catch (err) {
        req.error = err;
        req.onerror?.({});
      }
    });
    return req;
  }

  const db = {
    objectStoreNames: {
      contains: (name: string) => stores.has(name),
    },
    createObjectStore: (name: string, opts: { keyPath: string }) => {
      stores.set(name, { data: new Map(), keyPath: opts.keyPath });
      return {
        createIndex: () => {},
      };
    },
    close: () => {},
    onversionchange: null as (() => void) | null,
    transaction: (storeName: string) => {
      const store = stores.get(storeName);
      if (!store) throw new Error(`Missing store: ${storeName}`);
      return {
        onerror: null as (() => void) | null,
        onabort: null as (() => void) | null,
        objectStore: () => ({
          put: (value: Record<string, string | number>) =>
            makeReq(() => {
              const key = value[store.keyPath];
              store.data.set(key, structuredClone(value));
              return key;
            }),
          get: (key: string | number) =>
            makeReq(() => {
              const val = store.data.get(key);
              return val === undefined ? undefined : structuredClone(val);
            }),
          getAll: () =>
            makeReq(() =>
              Array.from(store.data.values()).map((v) => structuredClone(v)),
            ),
          delete: (key: string | number) =>
            makeReq(() => {
              store.data.delete(key);
              return undefined;
            }),
        }),
      };
    },
  };

  return {
    open: () => {
      const req: {
        result: typeof db;
        onupgradeneeded: (() => void) | null;
        onsuccess: (() => void) | null;
        onerror: (() => void) | null;
        onblocked: (() => void) | null;
      } = {
        result: db,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

describe("mobile-web offline-cache.js", () => {
  it("stores and retrieves articles, lists, and bootstrap metadata", async () => {
    let clock = 1000;
    const cache = offlineCacheModule.createOfflineCache({
      indexedDB: createMockIndexedDb(),
      maxArticles: 10,
      now: () => {
        clock += 10;
        return clock;
      },
    });

    expect(cache.isAvailable()).toBe(true);

    const saved = await cache.putArticle(
      42,
      {
        id: 42,
        feedId: 5,
        feedTitle: "Editorial Weekly",
        title: "Offline Reading Architecture",
        summary: "Cached summary text",
        content: "<p>Full body</p>",
      },
      [{ id: 1, quote: "Important line" }],
    );
    expect(saved).toBe(true);

    const loaded = await cache.getArticle(42);
    expect(loaded).not.toBeNull();
    expect(loaded?.detail.title).toBe("Offline Reading Architecture");
    expect(loaded?.highlights).toHaveLength(1);

    await cache.putList("savedView:9", [
      { id: 42, title: "Offline Reading Architecture" },
    ]);
    const list = await cache.getList("savedView:9");
    expect(list?.items).toHaveLength(1);

    await cache.putMeta("bootstrap", {
      savedViews: [{ id: 9, name: "Deep Reads" }],
      topics: [{ id: 3, name: "Systems" }],
      tags: [{ id: 4, name: "rust" }],
    });
    const meta = (await cache.getMeta("bootstrap")) as {
      savedViews: Array<{ id: number; name: string }>;
      topics: Array<{ id: number; name: string }>;
      tags: Array<{ id: number; name: string }>;
    } | null;
    expect(meta?.savedViews[0].name).toBe("Deep Reads");
    expect(meta?.topics[0].name).toBe("Systems");
    expect(meta?.tags[0].name).toBe("rust");
  });

  it("evicts least-recently-accessed articles when exceeding maxArticles", async () => {
    let clock = 100;
    const cache = offlineCacheModule.createOfflineCache({
      indexedDB: createMockIndexedDb(),
      maxArticles: 3,
      now: () => {
        clock += 100;
        return clock;
      },
    });

    await cache.putArticle(1, { id: 1, title: "One" }, []);
    await cache.putArticle(2, { id: 2, title: "Two" }, []);
    await cache.putArticle(3, { id: 3, title: "Three" }, []);

    // Access article 1 so article 2 becomes the least recently used.
    const touched = await cache.getArticle(1);
    expect(touched?.detail.title).toBe("One");

    // Inserting article 4 should evict article 2.
    await cache.putArticle(4, { id: 4, title: "Four" }, []);

    const ids = await cache.listCachedArticleIds();
    expect(ids.sort((a: number, b: number) => a - b)).toEqual([1, 3, 4]);
    expect(await cache.getArticle(2)).toBeNull();
  });

  it("degrades silently when IndexedDB is unavailable or blocked", async () => {
    const nullCache = offlineCacheModule.createOfflineCache({
      indexedDB: null,
    });
    expect(nullCache.isAvailable()).toBe(false);
    expect(await nullCache.putArticle(1, { id: 1, title: "A" }, [])).toBe(
      false,
    );
    expect(await nullCache.getArticle(1)).toBeNull();
    expect(await nullCache.listCachedArticleIds()).toEqual([]);

    const throwingCache = offlineCacheModule.createOfflineCache({
      indexedDB: {
        open: () => {
          throw new Error("SecurityError: private mode");
        },
      },
    });
    expect(await throwingCache.putMeta("bootstrap", { ok: true })).toBe(false);
    expect(await throwingCache.getMeta("bootstrap")).toBeNull();
    expect(throwingCache.isAvailable()).toBe(false);
  });

  it("wires offline-cache.js before app.js and supports drawer groups & offline fallback", () => {
    const html = readFileSync("src-tauri/mobile-web/index.html", "utf8");
    const offlineIdx = html.indexOf(
      '<script src="/offline-cache.js"></script>',
    );
    const appIdx = html.indexOf('<script src="/app.js"></script>');
    expect(offlineIdx).toBeGreaterThan(-1);
    expect(appIdx).toBeGreaterThan(offlineIdx);
    expect(html).toContain('id="list-offline-cached-btn"');

    const appJs = readFileSync("src-tauri/mobile-web/app.js", "utf8");
    const svPos = appJs.indexOf("section:savedViews");
    const topicPos = appJs.indexOf("section:topics");
    const tagPos = appJs.indexOf("section:tags");
    expect(svPos).toBeGreaterThan(-1);
    expect(topicPos).toBeGreaterThan(svPos);
    expect(tagPos).toBeGreaterThan(topicPos);
    expect(appJs).toContain("scheduleReadLaterPrefetch");
    expect(appJs).toContain("renderReaderOfflineUncached");
    expect(appJs).toContain("reader-back-cached-btn");
  });
});
