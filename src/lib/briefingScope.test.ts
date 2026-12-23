import { describe, expect, it } from "vitest";
import type { BriefingScopeKind } from "../types";
import {
  BRIEFING_DAY_OPTIONS,
  formatBriefingScopeKey,
  resolveBriefingScope,
} from "./briefingScope";

const translations: Record<string, string> = {
  "smart.all": "All",
  "smart.unread": "Unread",
  "smart.starred": "Starred",
};

const t = (key: string) => translations[key] ?? key;

const folders = [
  { id: 10, name: "Tech" },
  { id: 20, name: "Design" },
];

const feeds = [
  { id: 101, title: "Rust Blog" },
  { id: 202, title: "Web Weekly" },
];

describe("BRIEFING_DAY_OPTIONS", () => {
  it("exports the expected day range options in order", () => {
    expect(BRIEFING_DAY_OPTIONS).toEqual([1, 3, 7]);
  });
});

describe("resolveBriefingScope", () => {
  it("resolves the 'all' scope", () => {
    expect(resolveBriefingScope("all", folders, feeds, t)).toEqual({
      scopeKind: "all",
      folderId: null,
      feedId: null,
      unreadOnly: false,
      starredOnly: false,
      scopeLabel: "All",
    });
  });

  it("resolves the 'unread' scope", () => {
    expect(resolveBriefingScope("unread", folders, feeds, t)).toEqual({
      scopeKind: "unread",
      folderId: null,
      feedId: null,
      unreadOnly: true,
      starredOnly: false,
      scopeLabel: "Unread",
    });
  });

  it("resolves the 'starred' scope", () => {
    expect(resolveBriefingScope("starred", folders, feeds, t)).toEqual({
      scopeKind: "starred",
      folderId: null,
      feedId: null,
      unreadOnly: false,
      starredOnly: true,
      scopeLabel: "Starred",
    });
  });

  it("resolves a valid 'folder:<id>' scope", () => {
    expect(resolveBriefingScope("folder:10", folders, feeds, t)).toEqual({
      scopeKind: "folder",
      folderId: 10,
      feedId: null,
      unreadOnly: false,
      starredOnly: false,
      scopeLabel: "Tech",
    });
  });

  it("falls back to smart.all label when folder id is missing", () => {
    expect(resolveBriefingScope("folder:999", folders, feeds, t)).toEqual({
      scopeKind: "folder",
      folderId: 999,
      feedId: null,
      unreadOnly: false,
      starredOnly: false,
      scopeLabel: "All",
    });
  });

  it("resolves a valid 'feed:<id>' scope", () => {
    expect(resolveBriefingScope("feed:202", folders, feeds, t)).toEqual({
      scopeKind: "feed",
      folderId: null,
      feedId: 202,
      unreadOnly: false,
      starredOnly: false,
      scopeLabel: "Web Weekly",
    });
  });

  it("falls back to smart.all label when feed id is missing", () => {
    expect(resolveBriefingScope("feed:888", folders, feeds, t)).toEqual({
      scopeKind: "feed",
      folderId: null,
      feedId: 888,
      unreadOnly: false,
      starredOnly: false,
      scopeLabel: "All",
    });
  });

  it("falls back to 'all' for unrecognized scope keys", () => {
    expect(resolveBriefingScope("unknown:1", folders, feeds, t)).toEqual({
      scopeKind: "all",
      folderId: null,
      feedId: null,
      unreadOnly: false,
      starredOnly: false,
      scopeLabel: "All",
    });

    expect(resolveBriefingScope("", folders, feeds, t)).toEqual({
      scopeKind: "all",
      folderId: null,
      feedId: null,
      unreadOnly: false,
      starredOnly: false,
      scopeLabel: "All",
    });
  });
});

describe("formatBriefingScopeKey", () => {
  it("formats folder and feed scopes with their ids", () => {
    expect(
      formatBriefingScopeKey({
        scopeKind: "folder",
        folderId: 10,
        feedId: null,
      }),
    ).toBe("folder:10");

    expect(
      formatBriefingScopeKey({
        scopeKind: "feed",
        folderId: null,
        feedId: 202,
      }),
    ).toBe("feed:202");
  });

  it("formats smart scopes directly", () => {
    expect(
      formatBriefingScopeKey({
        scopeKind: "all",
        folderId: null,
        feedId: null,
      }),
    ).toBe("all");

    expect(
      formatBriefingScopeKey({
        scopeKind: "unread",
        folderId: null,
        feedId: null,
      }),
    ).toBe("unread");

    expect(
      formatBriefingScopeKey({
        scopeKind: "starred",
        folderId: null,
        feedId: null,
      }),
    ).toBe("starred");
  });

  it("falls back to scopeKind when folderId or feedId is null and to 'all' when empty", () => {
    expect(
      formatBriefingScopeKey({
        scopeKind: "folder",
        folderId: null,
        feedId: null,
      }),
    ).toBe("folder");

    expect(
      formatBriefingScopeKey({
        scopeKind: "feed",
        folderId: null,
        feedId: null,
      }),
    ).toBe("feed");

    expect(
      formatBriefingScopeKey({
        scopeKind: "" as BriefingScopeKind,
        folderId: null,
        feedId: null,
      }),
    ).toBe("all");
  });
});
