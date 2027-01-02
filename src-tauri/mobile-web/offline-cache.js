(() => {
  const DEFAULT_DB_NAME = "papr-mobile-offline";
  const DEFAULT_DB_VERSION = 1;
  const DEFAULT_MAX_ARTICLES = 100;
  const STORE_ARTICLES = "articles";
  const STORE_LISTS = "lists";
  const STORE_META = "meta";

  function toArticleSummary(record) {
    if (!record || !record.detail) return null;
    const d = record.detail;
    return {
      id: d.id != null ? d.id : record.id,
      feedId: d.feedId != null ? d.feedId : 0,
      feedTitle: d.feedTitle || "",
      title: d.title || "",
      url: d.url || "",
      author: d.author || "",
      summary: d.summary || "",
      publishedAt: d.publishedAt || "",
      isRead: Boolean(d.isRead),
      isStarred: Boolean(d.isStarred),
      isReadLater: Boolean(d.isReadLater),
      thumbnailUrl: d.thumbnailUrl || null,
      enclosureUrl: d.enclosureUrl || null,
      enclosureType: d.enclosureType || null,
      durationSecs: d.durationSecs != null ? d.durationSecs : null,
      cachedAt: record.cachedAt || 0,
      accessedAt: record.accessedAt || 0,
    };
  }

  function createOfflineCache(options = {}) {
    const dbName = options.dbName || DEFAULT_DB_NAME;
    const dbVersion = options.dbVersion || DEFAULT_DB_VERSION;
    const maxArticles = Math.max(
      1,
      Number(options.maxArticles || DEFAULT_MAX_ARTICLES),
    );
    const idbFactory =
      "indexedDB" in options
        ? options.indexedDB
        : typeof indexedDB !== "undefined"
          ? indexedDB
          : null;
    const nowFn =
      typeof options.now === "function" ? options.now : () => Date.now();

    let dbPromise = null;
    let disabled = !idbFactory;

    function openDb() {
      if (disabled || !idbFactory) return Promise.resolve(null);
      if (dbPromise) return dbPromise;
      dbPromise = new Promise((resolve) => {
        try {
          const req = idbFactory.open(dbName, dbVersion);
          req.onupgradeneeded = () => {
            try {
              const db = req.result;
              if (!db.objectStoreNames.contains(STORE_ARTICLES)) {
                const store = db.createObjectStore(STORE_ARTICLES, {
                  keyPath: "id",
                });
                if (typeof store.createIndex === "function") {
                  store.createIndex("accessedAt", "accessedAt", {
                    unique: false,
                  });
                }
              }
              if (!db.objectStoreNames.contains(STORE_LISTS)) {
                db.createObjectStore(STORE_LISTS, { keyPath: "key" });
              }
              if (!db.objectStoreNames.contains(STORE_META)) {
                db.createObjectStore(STORE_META, { keyPath: "key" });
              }
            } catch {
              // Ignore schema upgrade errors in restricted environments.
            }
          };
          req.onsuccess = () => {
            const db = req.result;
            db.onversionchange = () => {
              try {
                db.close();
              } catch {}
              dbPromise = null;
            };
            resolve(db);
          };
          req.onerror = () => {
            disabled = true;
            dbPromise = null;
            resolve(null);
          };
          req.onblocked = () => {
            resolve(null);
          };
        } catch {
          disabled = true;
          dbPromise = null;
          resolve(null);
        }
      });
      return dbPromise;
    }

    function runTx(storeName, mode, work, fallbackValue) {
      return openDb().then((db) => {
        if (!db) return fallbackValue;
        return new Promise((resolve) => {
          try {
            const tx = db.transaction(storeName, mode);
            const store = tx.objectStore(storeName);
            let settled = false;
            const finish = (val) => {
              if (!settled) {
                settled = true;
                resolve(val);
              }
            };
            const res = work(store, tx, finish);
            if (res && typeof res.then === "function") {
              res.then(finish, () => finish(fallbackValue));
            }
            tx.onerror = () => finish(fallbackValue);
            tx.onabort = () => finish(fallbackValue);
          } catch {
            resolve(fallbackValue);
          }
        });
      });
    }

    function reqToPromise(req) {
      return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error("IDB request error"));
      });
    }

    async function pruneArticles(limit = maxArticles) {
      const cap = Math.max(1, Number(limit || maxArticles));
      return runTx(
        STORE_ARTICLES,
        "readwrite",
        async (store) => {
          const all = (await reqToPromise(store.getAll())) || [];
          if (all.length <= cap) return 0;
          all.sort((a, b) => (a.accessedAt || 0) - (b.accessedAt || 0));
          const toRemove = all.slice(0, all.length - cap);
          for (const rec of toRemove) {
            await reqToPromise(store.delete(rec.id));
          }
          return toRemove.length;
        },
        0,
      );
    }

    async function putArticle(id, detail, highlights = []) {
      const numId = Number(id);
      if (!Number.isFinite(numId) || !detail) return false;
      const ts = nowFn();
      const ok = await runTx(
        STORE_ARTICLES,
        "readwrite",
        async (store) => {
          const existing = await reqToPromise(store.get(numId)).catch(
            () => null,
          );
          const record = {
            id: numId,
            detail,
            highlights: Array.isArray(highlights) ? highlights : [],
            cachedAt: existing?.cachedAt || ts,
            accessedAt: ts,
          };
          await reqToPromise(store.put(record));
          return true;
        },
        false,
      );
      if (ok) {
        await pruneArticles(maxArticles);
      }
      return ok;
    }

    async function getArticle(id) {
      const numId = Number(id);
      if (!Number.isFinite(numId)) return null;
      const rec = await runTx(
        STORE_ARTICLES,
        "readwrite",
        async (store) => {
          const found = await reqToPromise(store.get(numId));
          if (!found) return null;
          const updated = { ...found, accessedAt: nowFn() };
          try {
            await reqToPromise(store.put(updated));
          } catch {
            // Touch failure should not prevent returning cached content.
          }
          return updated;
        },
        null,
      );
      return rec || null;
    }

    async function listCachedArticleIds() {
      return runTx(
        STORE_ARTICLES,
        "readonly",
        async (store) => {
          const all = (await reqToPromise(store.getAll())) || [];
          return all
            .map((rec) => Number(rec.id))
            .filter((n) => Number.isFinite(n));
        },
        [],
      );
    }

    async function listCachedArticles(limit = maxArticles) {
      const cap = Math.max(1, Number(limit || maxArticles));
      return runTx(
        STORE_ARTICLES,
        "readonly",
        async (store) => {
          const all = (await reqToPromise(store.getAll())) || [];
          all.sort((a, b) => (b.accessedAt || 0) - (a.accessedAt || 0));
          return all.slice(0, cap).map(toArticleSummary).filter(Boolean);
        },
        [],
      );
    }

    async function putList(key, items) {
      if (!key) return false;
      const ts = nowFn();
      return runTx(
        STORE_LISTS,
        "readwrite",
        async (store) => {
          await reqToPromise(
            store.put({
              key: String(key),
              items: Array.isArray(items) ? items : [],
              cachedAt: ts,
            }),
          );
          return true;
        },
        false,
      );
    }

    async function getList(key) {
      if (!key) return null;
      return runTx(
        STORE_LISTS,
        "readonly",
        async (store) => {
          const found = await reqToPromise(store.get(String(key)));
          return found ? found : null;
        },
        null,
      );
    }

    async function putMeta(key, value) {
      if (!key) return false;
      const ts = nowFn();
      return runTx(
        STORE_META,
        "readwrite",
        async (store) => {
          await reqToPromise(
            store.put({
              key: String(key),
              value,
              cachedAt: ts,
            }),
          );
          return true;
        },
        false,
      );
    }

    async function getMeta(key) {
      if (!key) return null;
      return runTx(
        STORE_META,
        "readonly",
        async (store) => {
          const found = await reqToPromise(store.get(String(key)));
          return found ? found.value : null;
        },
        null,
      );
    }

    function isAvailable() {
      return !disabled && Boolean(idbFactory);
    }

    return {
      isAvailable,
      putArticle,
      getArticle,
      listCachedArticleIds,
      listCachedArticles,
      putList,
      getList,
      putMeta,
      getMeta,
      pruneArticles,
      maxArticles,
    };
  }

  const defaultInstance = createOfflineCache();
  defaultInstance.createOfflineCache = createOfflineCache;
  defaultInstance.DEFAULT_MAX_ARTICLES = DEFAULT_MAX_ARTICLES;

  if (typeof globalThis !== "undefined") {
    globalThis.PaprOfflineCache = defaultInstance;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = defaultInstance;
  }
})();
