// Ensure globalThis.localStorage is usable before any test module imports run.
// Production modules (`src/i18n.ts`, `src/store.ts`) read `localStorage` at
// module initialization time, and Node's experimental/disabled `localStorage`
// global can shadow jsdom's implementation. Keep the conditional guard so a
// working native `Storage` instance (e.g. spied on via `Storage.prototype`) is
// preserved untouched.
if (
  typeof globalThis.localStorage === "undefined" ||
  typeof globalThis.localStorage?.getItem !== "function"
) {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => {
        store.clear();
      },
    },
  });
}
