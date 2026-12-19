import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import ja from "../locales/ja.json";
import zh from "../locales/zh.json";

const namespaces = Object.keys(en);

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
});
