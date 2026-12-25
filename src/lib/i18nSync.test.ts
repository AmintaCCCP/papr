import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import ja from "../locales/ja.json";
import zh from "../locales/zh.json";

const namespaces = Object.keys(en);

const REPO_ROOT = new URL("../../", import.meta.url);
const SKIP_DIRS = new Set(["locales", "target", "node_modules", "dist"]);
const SOURCE_FILE_RE = /\.(ts|tsx|js|jsx|rs)$/;
const TEST_FILE_RE = /\.test\.(ts|tsx|js|jsx)$/;

/**
 * Dynamic translation key patterns looked up via template literals at runtime
 * (e.g. `error.${code}`, `ai.tool.${name}`, `settings.filters.${field}`).
 */
const DYNAMIC_KEY_PATTERNS: readonly RegExp[] = [
  /^ai\.tool\./,
  /^briefing\.days/,
  /^commandPalette\.mode/,
  /^error\./,
  /^highlights\.color\./,
  /^settings\.ai\.task\./,
  /^settings\.filters\./,
  /^settings\.integrations\.field\./,
  /^settings\.integrations\..+Hint$/,
  /^settings\.parsers\.field\./,
];

interface DirEntry {
  name: string;
  isDirectory(): boolean;
}

function collectSourceCorpus(dirUrl: URL): string {
  const chunks: string[] = [];
  const entries = readdirSync(dirUrl, { withFileTypes: true }) as DirEntry[];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      chunks.push(collectSourceCorpus(new URL(`${entry.name}/`, dirUrl)));
    } else if (
      SOURCE_FILE_RE.test(entry.name) &&
      !TEST_FILE_RE.test(entry.name)
    ) {
      chunks.push(readFileSync(new URL(entry.name, dirUrl), "utf8") as string);
    }
  }
  return chunks.join("\n");
}

function collectKeys(obj: unknown, prefix = ""): string[] {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];
  const out: string[] = [];
  for (const [key, val] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (val && typeof val === "object" && !Array.isArray(val)) {
      out.push(...collectKeys(val, path));
    } else {
      out.push(path);
    }
  }
  return out.sort();
}

describe("locale key parity", () => {
  it("topics and error namespaces have identical keys in en / zh / ja", () => {
    for (const ns of ["topics", "error"]) {
      const reference = Object.keys((en as Record<string, object>)[ns]).sort();
      expect(Object.keys((zh as Record<string, object>)[ns]).sort()).toEqual(
        reference,
      );
      expect(Object.keys((ja as Record<string, object>)[ns]).sort()).toEqual(
        reference,
      );
    }
  });

  it("every top-level namespace exists in all three locales", () => {
    for (const lang of [zh, ja]) {
      expect(Object.keys(lang).sort()).toEqual(namespaces.sort());
    }
  });

  it("all nested translation keys have 100% parity across en / zh / ja", () => {
    const reference = collectKeys(en);
    expect(collectKeys(zh)).toEqual(reference);
    expect(collectKeys(ja)).toEqual(reference);
  });

  it("topic and AI semantic settings copy omits internal retrieval jargon and benchmark anecdotes", () => {
    const bundles = [
      { name: "en", topics: en.topics, ai: en.settings.ai },
      { name: "zh", topics: zh.topics, ai: zh.settings.ai },
      { name: "ja", topics: ja.topics, ai: ja.settings.ai },
    ];
    const forbidden = [
      /1,?668/i,
      /vector fallback/i,
      /semantic recall/i,
      /zero llm calls/i,
      /embedding engine/i,
      /by vector/i,
      /向量引擎/,
      /向量回退/,
      /语义召回/,
      /零 LLM 调用/,
      /埋め込みエンジン/,
      /ベクトル代替/,
    ];
    for (const bundle of bundles) {
      const text = JSON.stringify({
        topics: bundle.topics,
        semanticEngine: bundle.ai.semanticEngine,
        semanticUnsupported: bundle.ai.semanticUnsupported,
      });
      for (const pattern of forbidden) {
        expect(text, `${bundle.name} matched ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it("every translation key in en.json is referenced in src/ or src-tauri/", () => {
    const corpus = [
      collectSourceCorpus(new URL("src/", REPO_ROOT)),
      collectSourceCorpus(new URL("src-tauri/", REPO_ROOT)),
    ].join("\n");

    const unused = collectKeys(en).filter(
      (key) =>
        !DYNAMIC_KEY_PATTERNS.some((pattern) => pattern.test(key)) &&
        !corpus.includes(key),
    );

    expect(unused, `Unused translation keys: ${unused.join(", ")}`).toEqual([]);
  });

  it("every static t(...) key referenced in src/ exists in en.json", () => {
    const srcCorpus = collectSourceCorpus(new URL("src/", REPO_ROOT));
    const knownKeys = new Set(collectKeys(en));
    const staticCallRe =
      /(?:^|[^\w$])t\(\s*["']([a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+)["']/gm;
    const missing = new Set<string>();
    for (const match of srcCorpus.matchAll(staticCallRe)) {
      const key = match[1];
      if (!knownKeys.has(key)) {
        missing.add(key);
      }
    }
    expect(
      Array.from(missing).sort(),
      `Missing translation keys in en.json: ${Array.from(missing).sort().join(", ")}`,
    ).toEqual([]);
  });

  it("every production backend AppError::code / coded_detail exists in en / zh / ja error namespaces", () => {
    // Internal sentinel codes caught and handled inside dedup_runner.rs without
    // ever surfacing to the frontend UI.
    const INTERNAL_ONLY_CODES = new Set([
      "dedupRunNotRunning",
      "dedupSourceNotUnread",
    ]);

    const collectRustProductionCodes = (dirUrl: URL): string[] => {
      const codes: string[] = [];
      const entries = readdirSync(dirUrl, {
        withFileTypes: true,
      }) as DirEntry[];
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue;
          codes.push(
            ...collectRustProductionCodes(new URL(`${entry.name}/`, dirUrl)),
          );
        } else if (entry.name.endsWith(".rs")) {
          const raw = readFileSync(new URL(entry.name, dirUrl), "utf8");
          const prodOnly =
            raw.split(/\r?\n#\[cfg\(test\)\]\s*\r?\nmod tests\b/)[0] ?? raw;
          for (const match of prodOnly.matchAll(
            /AppError::(?:code|coded_detail)\(\s*"([a-zA-Z0-9_]+)"/g,
          )) {
            const code = match[1];
            if (!INTERNAL_ONLY_CODES.has(code)) {
              codes.push(code);
            }
          }
        }
      }
      return codes;
    };

    const backendCodes = Array.from(
      new Set([
        ...collectRustProductionCodes(
          new URL("crates/papr-core/src/", REPO_ROOT),
        ),
        ...collectRustProductionCodes(new URL("src-tauri/src/", REPO_ROOT)),
      ]),
    ).sort();

    expect(backendCodes.length).toBeGreaterThan(100);

    for (const [lang, bundle] of [
      ["en", en.error],
      ["zh", zh.error],
      ["ja", ja.error],
    ] as const) {
      const known = new Set(Object.keys(bundle));
      const missing = backendCodes.filter((code) => !known.has(code));
      expect(
        missing,
        `Missing backend error codes in ${lang}.json: ${missing.join(", ")}`,
      ).toEqual([]);
    }
  });
});
