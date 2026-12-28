import type { IconName } from "../components/Icon";

export const SAVED_VIEW_ICONS = [
  "sparkle",
  "layers",
  "book-open",
  "flask",
  "bookmark",
  "star",
  "tag",
  "search",
] as const satisfies readonly IconName[];

export type SavedViewIcon = (typeof SAVED_VIEW_ICONS)[number];

export function isSavedViewIcon(name: string): name is IconName {
  return (SAVED_VIEW_ICONS as readonly string[]).includes(name);
}
