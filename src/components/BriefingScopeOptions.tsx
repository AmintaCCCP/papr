import { flattenFoldersWithPath } from "../lib/folderTree";
import type { Feed, Folder } from "../types";

interface BriefingScopeOptionsProps {
  folders: readonly Pick<Folder, "id" | "name" | "parentId">[];
  feeds: readonly Pick<Feed, "id" | "title">[];
  t: (key: string) => string;
}

export function BriefingScopeOptions({
  folders,
  feeds,
  t,
}: BriefingScopeOptionsProps) {
  const flatFolders = flattenFoldersWithPath(
    folders.map((f, idx) => ({
      id: f.id,
      name: f.name,
      position: idx,
      parentId: f.parentId ?? null,
    })),
  );
  return (
    <>
      <option value="all">{t("smart.all")}</option>
      <option value="unread">{t("smart.unread")}</option>
      <option value="starred">{t("smart.starred")}</option>
      {flatFolders.map(({ folder: f, pathLabel }) => (
        <option key={`folder-${f.id}`} value={`folder:${f.id}`}>
          {pathLabel}
        </option>
      ))}
      {feeds.map((f) => (
        <option key={`feed-${f.id}`} value={`feed:${f.id}`}>
          {f.title}
        </option>
      ))}
    </>
  );
}
