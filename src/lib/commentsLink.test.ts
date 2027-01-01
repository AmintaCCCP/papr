import { describe, expect, it } from "vitest";
import {
  extractCommentsHost,
  getCommentsEntryCopy,
  resolveCommentsUrl,
} from "./commentsLink";

describe("resolveCommentsUrl", () => {
  it("returns trimmed http/https comments URLs when distinct from article URL", () => {
    expect(
      resolveCommentsUrl(
        "  https://news.ycombinator.com/item?id=12345  ",
        "https://blog.example.com/post",
      ),
    ).toBe("https://news.ycombinator.com/item?id=12345");
    expect(resolveCommentsUrl("http://lobste.rs/s/abc123/sqlite", null)).toBe(
      "http://lobste.rs/s/abc123/sqlite",
    );
  });

  it("rejects empty, null, malformed, or non-http(s) URLs", () => {
    for (const bad of [
      null,
      undefined,
      "",
      "   ",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "mailto:test@example.com",
      "data:text/html,hi",
      "/relative/path",
    ]) {
      expect(
        resolveCommentsUrl(bad, "https://blog.example.com/post"),
      ).toBeNull();
    }
  });

  it("deduplicates comments URL equivalent to article URL across trailing slashes, host case, and default ports", () => {
    expect(
      resolveCommentsUrl(
        "https://example.com/posts/1/",
        "https://example.com/posts/1",
      ),
    ).toBeNull();
    expect(
      resolveCommentsUrl(
        "HTTPS://EXAMPLE.COM/posts/1",
        "https://example.com/posts/1/",
      ),
    ).toBeNull();
    expect(
      resolveCommentsUrl(
        "https://example.com:443/posts/1",
        "https://example.com/posts/1",
      ),
    ).toBeNull();
    expect(
      resolveCommentsUrl("https://example.com/", "https://example.com"),
    ).toBeNull();
  });

  it("preserves comments URLs that differ by query or path from article URL", () => {
    expect(
      resolveCommentsUrl(
        "https://example.com/posts/1#comments",
        "https://example.com/posts/1",
      ),
    ).toBe("https://example.com/posts/1#comments");
    expect(
      resolveCommentsUrl(
        "https://example.com/posts/1?tab=comments",
        "https://example.com/posts/1",
      ),
    ).toBe("https://example.com/posts/1?tab=comments");
  });
});

describe("extractCommentsHost", () => {
  it("strips leading www. and lowercases hostname", () => {
    expect(
      extractCommentsHost("https://www.reddit.com/r/rust/comments/1"),
    ).toBe("reddit.com");
    expect(extractCommentsHost("https://WWW.V2EX.COM/t/12345")).toBe(
      "v2ex.com",
    );
    expect(
      extractCommentsHost("https://news.ycombinator.com/item?id=12345"),
    ).toBe("news.ycombinator.com");
  });

  it("returns null for invalid or non-web URLs", () => {
    expect(extractCommentsHost(null)).toBeNull();
    expect(extractCommentsHost("javascript:void(0)")).toBeNull();
    expect(extractCommentsHost("not a url")).toBeNull();
  });
});

describe("getCommentsEntryCopy", () => {
  it("provides localized Chinese, English, and Japanese labels", () => {
    const zh = getCommentsEntryCopy("zh-CN");
    expect(zh.metaLabel("news.ycombinator.com")).toBe(
      "社区讨论 · news.ycombinator.com",
    );
    expect(zh.toolbarTooltip("news.ycombinator.com")).toBe(
      "查看社区讨论（news.ycombinator.com） · Shift+C",
    );

    const en = getCommentsEntryCopy("en-US");
    expect(en.metaLabel("lobste.rs")).toBe("Discussion · lobste.rs");
    expect(en.toolbarAriaLabel("lobste.rs")).toBe(
      "View discussion (lobste.rs)",
    );

    const ja = getCommentsEntryCopy("ja");
    expect(ja.metaLabel("v2ex.com")).toBe("コミュニティ議論 · v2ex.com");
  });
});
