import type { Feed, Folder } from "../types";

interface BriefingScopeOptionsProps {
  folders: readonly Pick<Folder, "id" | "name">[];
  feeds: readonly Pick<Feed, "id" | "title">[];
  t: (key: string) => string;
}

export function BriefingScopeOptions({
  folders,
  feeds,
  t,
}: BriefingScopeOptionsProps) {
  return (
    <>
      <option value="all">{t("smart.all")}</option>
      <option value="unread">{t("smart.unread")}</option>
      <option value="starred">{t("smart.starred")}</option>
      {folders.map((f) => (
        <option key={`folder-${f.id}`} value={`folder:${f.id}`}>
          {f.name}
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
