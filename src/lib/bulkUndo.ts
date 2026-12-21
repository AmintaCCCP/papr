// Shared helper for priority "undo" toasts after bulk or directional mark-read.
// Reverts only the exact article IDs whose read state changed and refreshes
// article/sidebar caches.

import * as api from "../api";
import i18n from "../i18n";
import { reportError, UNDO_MS, useToasts } from "../toast";

export function pushMarkReadUndoToast(opts: {
  text: string;
  changedIds: number[];
  onAfterRestore: () => void;
}): void {
  if (opts.changedIds.length === 0) return;
  const ids = [...opts.changedIds];
  let undone = false;

  const showToast = () => {
    useToasts.getState().push({
      text: opts.text,
      tone: "default",
      priority: "undo",
      duration: UNDO_MS,
      action: {
        label: i18n.t("common.undo"),
        run: () => {
          if (undone) return;
          undone = true;
          void (async () => {
            try {
              await api.markArticlesRead(ids, false);
              opts.onAfterRestore();
            } catch (e) {
              undone = false;
              reportError(e);
              showToast();
            }
          })();
        },
      },
    });
  };

  showToast();
}
