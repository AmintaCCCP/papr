import type { QueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import * as api from "../api";
import { reportError } from "../toast";

/**
 * Read an OPML/XML file selected by the user, import its feeds via the
 * backend, invalidate cached queries so newly imported feeds/folders appear
 * immediately, and surface a localized confirmation toast.
 */
export async function importOpmlFile(
  file: File,
  qc: QueryClient,
  t: TFunction,
  onToast: (msg: string) => void,
): Promise<number | null> {
  try {
    const count = await api.importOpml(await file.text());
    await qc.invalidateQueries();
    onToast(t("settings.subscriptions.opmlImported", { count }));
    return count;
  } catch (e) {
    reportError(e);
    return null;
  }
}
