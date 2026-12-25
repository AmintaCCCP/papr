// Ensure globalThis.localStorage is usable before any test module imports run.
// Production modules (`src/i18n.ts`, `src/store.ts`) read `localStorage` at
// module initialization time, and Node's experimental/disabled `localStorage`
// global can shadow jsdom's implementation (or throw when accessed without
// `--localstorage-file`). Keep the conditional guard so a working native
// `Storage` instance is preserved untouched.
function hasWorkingLocalStorage(): boolean {
  try {
    const ls = globalThis.localStorage;
    return (
      typeof ls !== "undefined" &&
      ls !== null &&
      typeof ls.getItem === "function" &&
      typeof ls.setItem === "function" &&
      typeof ls.removeItem === "function" &&
      typeof ls.clear === "function"
    );
  } catch {
    return false;
  }
}

if (!hasWorkingLocalStorage()) {
  const store = new Map<string, string>();
  const shim: Storage = {
    get length() {
      return store.size;
    },
    key: (index: number) => Array.from(store.keys())[index] ?? null,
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
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: shim,
  });
  if (typeof window !== "undefined" && window !== globalThis) {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: shim,
    });
  }
}
