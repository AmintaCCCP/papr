import { describe, expect, it } from "vitest";
import {
  clampXhsMaxDetails,
  defaultParsers,
  effectiveXhsFetchDetails,
  isParserSourceType,
  PARSER_KEYS,
  PARSER_SOURCE_TYPES,
  parseParsers,
  parserReady,
  XHS_DEFAULT_MAX_DETAILS_PER_REFRESH,
} from "./parsers";

describe("parseParsers", () => {
  it("degrades missing, empty and malformed blobs to the default shape", () => {
    const def = defaultParsers();
    expect(parseParsers(null)).toEqual(def);
    expect(parseParsers(undefined)).toEqual(def);
    expect(parseParsers("")).toEqual(def);
    expect(parseParsers("not json at all")).toEqual(def);
    expect(parseParsers('{"x": 3}')).toEqual(def);
    expect(parseParsers('{"y": {"enabled": true}}')).toEqual(def);
  });

  it("round-trips enabled and credential fields", () => {
    const raw = JSON.stringify({
      x: { enabled: true, authToken: " abc ", ct0: "123" },
      xiaohongshu: { enabled: true, cookie: " a1=1; web_session=2 " },
    });
    const parsed = parseParsers(raw);
    expect(parsed.x.enabled).toBe(true);
    expect(parsed.x.authToken).toBe("abc");
    expect(parsed.x.ct0).toBe("123");
    expect(parsed.xiaohongshu.enabled).toBe(true);
    expect(parsed.xiaohongshu.cookie).toBe("a1=1; web_session=2");
    expect(parsed.kuaishou.enabled).toBe(false);
  });

  it("preserves fields this UI does not edit across a load → save round trip", () => {
    // The Rust side reads `fetchDetails` / `maxDetailsPerRefresh` from the
    // same blob; dropping them on load would silently reset them on the next
    // Settings → Parsers save.
    const raw = JSON.stringify({
      x: { enabled: true },
      xiaohongshu: {
        enabled: true,
        cookie: "web_session=abc",
        fetchDetails: false,
        maxDetailsPerRefresh: 5,
        someFutureFlag: "kept",
      },
    });
    const parsed = parseParsers(raw);
    expect(parsed.xiaohongshu.fetchDetails).toBe(false);
    expect(parsed.xiaohongshu.maxDetailsPerRefresh).toBe(5);
    expect(parsed.xiaohongshu.someFutureFlag).toBe("kept");
    // A re-save serialises them again, unchanged.
    expect(JSON.parse(JSON.stringify(parsed)).xiaohongshu).toMatchObject({
      fetchDetails: false,
      maxDetailsPerRefresh: 5,
      someFutureFlag: "kept",
    });
  });

  it("never lets unknown shapes set enabled without an explicit true", () => {
    expect(parseParsers('{"x":{"enabled":"yes"}}').x.enabled).toBe(false);
    expect(parseParsers('{"x":{"enabled":1}}').x.enabled).toBe(false);
    // Blank credentials are stored as undefined, not empty strings.
    expect(
      parseParsers('{"x":{"authToken":"   "}}').x.authToken,
    ).toBeUndefined();
    expect(
      parseParsers('{"kuaishou":{"cookie":""}}').kuaishou.cookie,
    ).toBeUndefined();
  });

  it("clamps Xiaohongshu maxDetailsPerRefresh to 0–10 and drops invalid types", () => {
    expect(clampXhsMaxDetails(0)).toBe(0);
    expect(clampXhsMaxDetails(-5)).toBe(0);
    expect(clampXhsMaxDetails(25)).toBe(10);
    expect(clampXhsMaxDetails(4.8)).toBe(4);
    expect(clampXhsMaxDetails(Number.NaN)).toBe(
      XHS_DEFAULT_MAX_DETAILS_PER_REFRESH,
    );

    const parsed = parseParsers(
      JSON.stringify({
        xiaohongshu: {
          enabled: true,
          fetchDetails: "yes",
          maxDetailsPerRefresh: 99,
          extraField: 42,
        },
      }),
    );
    expect(parsed.xiaohongshu.fetchDetails).toBeUndefined();
    expect(parsed.xiaohongshu.maxDetailsPerRefresh).toBe(10);
    expect(parsed.xiaohongshu.extraField).toBe(42);
    expect(
      parseParsers(
        JSON.stringify({
          xiaohongshu: { enabled: true, maxDetailsPerRefresh: 0 },
        }),
      ).xiaohongshu.maxDetailsPerRefresh,
    ).toBe(0);
  });

  it("mirrors backend effective_fetch_details semantics", () => {
    expect(effectiveXhsFetchDetails({ enabled: true })).toBe(false);
    expect(effectiveXhsFetchDetails({ enabled: true, cookie: "   " })).toBe(
      false,
    );
    expect(
      effectiveXhsFetchDetails({ enabled: true, cookie: "web_session=abc" }),
    ).toBe(true);
    expect(
      effectiveXhsFetchDetails({
        enabled: true,
        cookie: "web_session=abc",
        fetchDetails: false,
      }),
    ).toBe(false);
    expect(
      effectiveXhsFetchDetails({ enabled: true, fetchDetails: true }),
    ).toBe(true);
    expect(effectiveXhsFetchDetails({ enabled: true }, true)).toBe(true);
    expect(
      effectiveXhsFetchDetails({ enabled: true, fetchDetails: false }, true),
    ).toBe(false);
  });

  it("covers every registered parser key", () => {
    expect(PARSER_KEYS).toContain("x");
    expect(PARSER_KEYS).toContain("xiaohongshu");
    expect(PARSER_KEYS).toContain("kuaishou");
    // The source-type list and the key list agree — the reader's extraction
    // skip depends on the same set the settings page renders.
    expect(PARSER_SOURCE_TYPES).toEqual(PARSER_KEYS);
  });
});

describe("parserReady", () => {
  it("requires both X cookies — no unauthenticated fallback", () => {
    expect(parserReady("x", { enabled: false })).toBe(false);
    expect(parserReady("x", { enabled: true, authToken: "a" })).toBe(false);
    expect(parserReady("x", { enabled: true, ct0: "c" })).toBe(false);
    expect(parserReady("x", { enabled: true, authToken: "a", ct0: "c" })).toBe(
      true,
    );
  });

  it("treats the cookie as the credential for the cookie-based parsers", () => {
    expect(parserReady("xiaohongshu", { enabled: true })).toBe(false);
    expect(parserReady("xiaohongshu", { enabled: true, cookie: "a=1" })).toBe(
      true,
    );
    expect(parserReady("kuaishou", { enabled: true, cookie: "a=1" })).toBe(
      true,
    );
    // authToken/ct0 never satisfy the cookie parsers.
    expect(
      parserReady("xiaohongshu", { enabled: true, authToken: "a", ct0: "c" }),
    ).toBe(false);
  });
});

describe("isParserSourceType", () => {
  it("matches parser kinds and nothing else", () => {
    for (const key of PARSER_SOURCE_TYPES) {
      expect(isParserSourceType(key)).toBe(true);
    }
    expect(isParserSourceType("rss")).toBe(false);
    expect(isParserSourceType("newsletter")).toBe(false);
    expect(isParserSourceType("rsshub")).toBe(false);
    expect(isParserSourceType("youtube")).toBe(false);
  });
});
