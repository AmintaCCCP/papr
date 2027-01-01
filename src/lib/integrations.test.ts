import { describe, expect, it } from "vitest";
import {
  activeIntegrations,
  BUILTIN_KEYS,
  BUILTIN_META,
  builtinReady,
  customReady,
  defaultIntegrations,
  MAX_ICON_LENGTH,
  normalizeNotionDatabaseId,
  parseIntegrations,
  resolveIntegrationIcon,
} from "./integrations";

describe("parseIntegrations", () => {
  it("returns defaults for absent / corrupt blobs", () => {
    for (const raw of [
      null,
      "",
      "not json",
      "[]",
      "42",
      '{"builtins":"oops"}',
    ]) {
      const parsed = parseIntegrations(raw);
      expect(parsed).toEqual(defaultIntegrations());
    }
  });

  it("parses a full blob and drops unknown fields", () => {
    const blob = JSON.stringify({
      useAiSummary: true,
      builtins: {
        cubox: {
          enabled: true,
          apiUrl: " https://cubox.pro/c/api/save/x ",
          junk: 1,
        },
      },
      customs: [
        {
          id: "a",
          name: "My hook",
          kind: "webhook",
          enabled: true,
          method: "put",
          url: "https://hook.test",
          headers: { "X-Auth": "t", "": "dropped", ok: 42 },
          body: '{"t":"[title]"}',
        },
        { id: "", enabled: true }, // malformed → skipped
        "junk", // skipped
      ],
    });
    const parsed = parseIntegrations(blob);
    expect(parsed.useAiSummary).toBe(true);
    expect(parsed.builtins.cubox).toEqual({
      enabled: true,
      apiUrl: "https://cubox.pro/c/api/save/x",
    });
    expect(parsed.builtins.readwise.enabled).toBe(false);
    expect(parsed.customs).toHaveLength(1);
    const hook = parsed.customs[0];
    expect(hook.method).toBe("PUT");
    expect(hook.headers).toEqual({ "X-Auth": "t", ok: "42" });
  });

  it("caps a bloated customs list", () => {
    const customs = Array.from({ length: 80 }, (_, i) => ({
      id: `c${i}`,
      name: `n${i}`,
      enabled: false,
    }));
    expect(parseIntegrations(JSON.stringify({ customs })).customs).toHaveLength(
      50,
    );
  });
});

describe("builtinReady", () => {
  it("requires every credential the kind needs", () => {
    expect(builtinReady("cubox", { enabled: true, apiUrl: "https://x" })).toBe(
      true,
    );
    expect(builtinReady("cubox", { enabled: true })).toBe(false);
    expect(
      builtinReady("outline", {
        enabled: true,
        endpoint: "https://w/api",
        token: "t",
        collection: "kb",
      }),
    ).toBe(true);
    expect(
      builtinReady("outline", {
        enabled: true,
        endpoint: "https://w/api",
        token: "t",
      }),
    ).toBe(false);
    expect(builtinReady("readwise", { enabled: false, token: "t" })).toBe(
      false,
    );
    // Eagle is zero-config by default (localhost:41595).
    expect(builtinReady("eagle", { enabled: true })).toBe(true);
    expect(builtinReady("eagle", { enabled: false })).toBe(false);
    expect(
      builtinReady("eagle", {
        enabled: true,
        endpoint: "http://127.0.0.1:41595",
      }),
    ).toBe(true);
  });
});

describe("customReady", () => {
  const hook = {
    id: "a",
    name: "hook",
    kind: "webhook" as const,
    enabled: true,
    method: "POST" as const,
    url: "https://hook.test",
  };
  it("webhook needs method + url", () => {
    expect(customReady(hook)).toBe(true);
    expect(customReady({ ...hook, url: undefined })).toBe(false);
    expect(customReady({ ...hook, enabled: false })).toBe(false);
  });
  it("url scheme needs a statically valid scheme", () => {
    const scheme = {
      id: "b",
      name: "s",
      kind: "urlScheme" as const,
      enabled: true,
    };
    expect(customReady({ ...scheme, scheme: "obsidian://new" })).toBe(true);
    // dynamic template — the prefix contains a token, validated in Rust
    expect(
      customReady({ ...scheme, scheme: "obsidian://new?name=[title]" }),
    ).toBe(true);
    // rejected shapes
    expect(customReady({ ...scheme, scheme: "obsidian" })).toBe(false);
    expect(customReady({ ...scheme })).toBe(false);
    expect(customReady({ ...scheme, scheme: "javascript://alert(1)" })).toBe(
      false,
    );
    expect(customReady({ ...scheme, scheme: "file:///etc" })).toBe(false);
    expect(customReady({ ...scheme, scheme: "x://" })).toBe(false);
    expect(customReady({ ...scheme, scheme: "://x" })).toBe(false);
    expect(customReady({ ...scheme, scheme: "a b://x" })).toBe(false);
  });
});

describe("resolveIntegrationIcon", () => {
  it("falls back when no icon is stored", () => {
    expect(resolveIntegrationIcon(undefined, "box")).toEqual({
      kind: "builtin",
      name: "box",
    });
    expect(resolveIntegrationIcon("nope", "box")).toEqual({
      kind: "builtin",
      name: "box",
    });
  });

  it("passes a known library name through", () => {
    expect(resolveIntegrationIcon("send", "box")).toEqual({
      kind: "builtin",
      name: "send",
    });
  });

  it("returns a data URL as an image", () => {
    const src = "data:image/png;base64,AAAA";
    expect(resolveIntegrationIcon(src, "box")).toEqual({ kind: "image", src });
  });

  it("drops an oversized data URL", () => {
    const src = "data:image/png;base64," + "A".repeat(MAX_ICON_LENGTH);
    expect(resolveIntegrationIcon(src, "box")).toEqual({
      kind: "builtin",
      name: "box",
    });
  });

  it("drops a non-image data URL", () => {
    for (const src of ["data:text/html,<b>x</b>", "data:application/json,{}"]) {
      expect(resolveIntegrationIcon(src, "box")).toEqual({
        kind: "builtin",
        name: "box",
      });
    }
  });

  it("keeps a valid icon through a parse round-trip", () => {
    const parsed = parseIntegrations(
      JSON.stringify({
        builtins: {
          cubox: { enabled: true, icon: "star", apiUrl: "https://x" },
        },
        customs: [
          {
            id: "a",
            name: "n",
            icon: "data:image/svg+xml;base64,AA",
            enabled: true,
          },
        ],
      }),
    );
    expect(parsed.builtins.cubox.icon).toBe("star");
    expect(parsed.customs[0].icon).toBe("data:image/svg+xml;base64,AA");
    // Unknown names and oversized data URLs are dropped on parse.
    const bad = parseIntegrations(
      JSON.stringify({
        builtins: { cubox: { icon: "bogus" } },
        customs: [
          {
            id: "b",
            icon: "data:image/png;base64," + "A".repeat(MAX_ICON_LENGTH),
          },
        ],
      }),
    );
    expect(bad.builtins.cubox.icon).toBeUndefined();
    expect(bad.customs[0].icon).toBeUndefined();
  });
  it("assigns every built-in integration its own dedicated brand icon", () => {
    for (const key of BUILTIN_KEYS) {
      expect(BUILTIN_META[key].icon).toBe(key);
      expect(resolveIntegrationIcon(key, "send")).toEqual({
        kind: "builtin",
        name: key,
      });
    }
  });
});

describe("activeIntegrations", () => {
  it("lists ready built-ins in display order then ready customs", () => {
    const settings = parseIntegrations(null);
    settings.builtins.zotero = { enabled: true, userId: "1", token: "t" };
    settings.builtins.cubox = { enabled: true, apiUrl: "https://cubox/x" };
    settings.builtins.readwise = { enabled: true }; // missing token → not active
    settings.customs.push(
      {
        id: "h1",
        name: "Hook",
        kind: "webhook",
        enabled: true,
        method: "POST",
        url: "https://hook.test",
      },
      {
        id: "h2",
        name: "Scheme",
        kind: "urlScheme",
        enabled: true,
        scheme: "obsidian://new",
      },
      {
        id: "h3",
        name: "Off",
        kind: "webhook",
        enabled: false,
        method: "POST",
        url: "https://hook.test",
      },
    );
    const active = activeIntegrations(settings);
    expect(active.map((a) => a.id)).toEqual(["cubox", "zotero", "h1", "h2"]);
    // Built-ins expose their credential fields (minus the enabled flag);
    // webhooks pass the template pieces through.
    expect(active[0].config).toEqual({ apiUrl: "https://cubox/x" });
    expect(active[2].config).toEqual({
      method: "POST",
      url: "https://hook.test",
      headers: {},
      body: undefined,
    });
    expect(active[3].config).toEqual({ scheme: "obsidian://new" });
  });

  it("activates zero-config Eagle and preserves optional endpoint", () => {
    const parsed = parseIntegrations(
      JSON.stringify({
        builtins: {
          eagle: { enabled: true, endpoint: " http://127.0.0.1:41595 " },
        },
      }),
    );
    expect(parsed.builtins.eagle).toEqual({
      enabled: true,
      endpoint: "http://127.0.0.1:41595",
    });
    const active = activeIntegrations(parsed);
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({
      id: "eagle",
      kind: "eagle",
      icon: "eagle",
      config: { endpoint: "http://127.0.0.1:41595" },
    });
  });

  it("parses and validates Notion with fieldMapping and SiYuan with folderPath", () => {
    const parsed = parseIntegrations(
      JSON.stringify({
        builtins: {
          notion: {
            enabled: true,
            token: " ntn_secret ",
            databaseId: " db-123 ",
            fieldMapping: {
              title: " Name ",
              url: " URL ",
              tags: " Tags ",
              unknown: "dropped",
            },
          },
          siyuan: {
            enabled: true,
            endpoint: " http://127.0.0.1:6806 ",
            token: " sy_token ",
            notebookId: " 20260101-nb ",
            folderPath: " /Papr ",
          },
        },
      }),
    );

    expect(parsed.builtins.notion).toEqual({
      enabled: true,
      token: "ntn_secret",
      databaseId: "db-123",
      fieldMapping: {
        title: "Name",
        url: "URL",
        tags: "Tags",
      },
    });
    expect(parsed.builtins.siyuan).toEqual({
      enabled: true,
      endpoint: "http://127.0.0.1:6806",
      token: "sy_token",
      notebookId: "20260101-nb",
      folderPath: "/Papr",
    });

    expect(builtinReady("notion", parsed.builtins.notion)).toBe(true);
    expect(builtinReady("notion", { enabled: true, token: "ntn_secret" })).toBe(
      false,
    );
    expect(builtinReady("siyuan", parsed.builtins.siyuan)).toBe(true);
    expect(builtinReady("siyuan", { enabled: true, token: "sy_token" })).toBe(
      false,
    );

    const active = activeIntegrations(parsed);
    expect(active.map((a) => a.id)).toEqual(["notion", "siyuan"]);
    expect(active[0]).toMatchObject({
      id: "notion",
      kind: "notion",
      icon: "notion",
      config: {
        token: "ntn_secret",
        databaseId: "db-123",
        fieldMapping: { title: "Name", url: "URL", tags: "Tags" },
      },
    });
    expect(active[1]).toMatchObject({
      id: "siyuan",
      kind: "siyuan",
      icon: "siyuan",
      config: {
        endpoint: "http://127.0.0.1:6806",
        token: "sy_token",
        notebookId: "20260101-nb",
        folderPath: "/Papr",
      },
    });
  });

  it("parses AnkiConnect endpoint, deckName, and noteType without adding a reader toolbar button", () => {
    const parsed = parseIntegrations(
      JSON.stringify({
        builtins: {
          ankiconnect: {
            enabled: true,
            endpoint: " http://127.0.0.1:8765 ",
            deckName: " Papr ",
            noteType: " Basic ",
          },
        },
      }),
    );
    expect(parsed.builtins.ankiconnect).toEqual({
      enabled: true,
      endpoint: "http://127.0.0.1:8765",
      deckName: "Papr",
      noteType: "Basic",
    });
    expect(activeIntegrations(parsed)).toHaveLength(0);
  });

  it("normalizes Notion database URLs/UUIDs and preserves persisted display names", () => {
    expect(
      normalizeNotionDatabaseId(
        "https://www.notion.so/workspace/Reading-List-1234567890abcdef1234567890abcdef?v=999",
      ),
    ).toBe("12345678-90ab-cdef-1234-567890abcdef");
    expect(
      normalizeNotionDatabaseId("12345678-90AB-CDEF-1234-567890ABCDEF"),
    ).toBe("12345678-90ab-cdef-1234-567890abcdef");

    const parsed = parseIntegrations(
      JSON.stringify({
        builtins: {
          notion: {
            enabled: true,
            token: "ntn_1",
            databaseId: "1234567890abcdef1234567890abcdef",
            databaseTitle: "Reading List",
          },
          siyuan: {
            enabled: true,
            endpoint: "http://127.0.0.1:6806",
            token: "sy_1",
            notebookId: "nb-1",
            notebookName: "Daily Notes",
          },
        },
      }),
    );
    expect(parsed.builtins.notion.databaseTitle).toBe("Reading List");
    expect(parsed.builtins.siyuan.notebookName).toBe("Daily Notes");
  });
});
