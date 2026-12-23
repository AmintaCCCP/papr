import type {
  BriefingSchedule,
  BriefingScopeKind,
  Feed,
  Folder,
} from "../types";

export const BRIEFING_DAY_OPTIONS = [1, 3, 7] as const;

export interface ResolvedBriefingScope {
  scopeKind: BriefingScopeKind;
  folderId: number | null;
  feedId: number | null;
  unreadOnly: boolean;
  starredOnly: boolean;
  scopeLabel: string;
}

export function resolveBriefingScope(
  scopeKey: string,
  folders: readonly Pick<Folder, "id" | "name">[],
  feeds: readonly Pick<Feed, "id" | "title">[],
  t: (key: string) => string,
): ResolvedBriefingScope {
  if (scopeKey === "unread") {
    return {
      scopeKind: "unread",
      folderId: null,
      feedId: null,
      unreadOnly: true,
      starredOnly: false,
      scopeLabel: t("smart.unread"),
    };
  }
  if (scopeKey === "starred") {
    return {
      scopeKind: "starred",
      folderId: null,
      feedId: null,
      unreadOnly: false,
      starredOnly: true,
      scopeLabel: t("smart.starred"),
    };
  }
  if (scopeKey.startsWith("folder:")) {
    const fid = Number(scopeKey.slice(7));
    const f = folders.find((x) => x.id === fid);
    return {
      scopeKind: "folder",
      folderId: fid,
      feedId: null,
      unreadOnly: false,
      starredOnly: false,
      scopeLabel: f?.name ?? t("smart.all"),
    };
  }
  if (scopeKey.startsWith("feed:")) {
    const fid = Number(scopeKey.slice(5));
    const f = feeds.find((x) => x.id === fid);
    return {
      scopeKind: "feed",
      folderId: null,
      feedId: fid,
      unreadOnly: false,
      starredOnly: false,
      scopeLabel: f?.title ?? t("smart.all"),
    };
  }
  return {
    scopeKind: "all",
    folderId: null,
    feedId: null,
    unreadOnly: false,
    starredOnly: false,
    scopeLabel: t("smart.all"),
  };
}

export function formatBriefingScopeKey(
  schedule: Pick<BriefingSchedule, "scopeKind" | "folderId" | "feedId">,
): string {
  if (schedule.scopeKind === "folder" && schedule.folderId != null) {
    return `folder:${schedule.folderId}`;
  }
  if (schedule.scopeKind === "feed" && schedule.feedId != null) {
    return `feed:${schedule.feedId}`;
  }
  return schedule.scopeKind || "all";
}
