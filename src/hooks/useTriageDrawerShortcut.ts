import { useEffect, useRef } from "react";
import { isComposingKey } from "../lib/ime";
import { hasActiveOverlay } from "../lib/overlay";
import { useToasts } from "../toast";

export function pushTriageDrawerEmptyToast(text: string): void {
  useToasts.getState().push({
    text,
    tone: "default",
    duration: 4000,
  });
}

interface UseTriageDrawerShortcutOptions {
  enabled: boolean;
  onToggle: () => void;
}

/**
 * Listen for `Alt+D` and `papr:triage-toggle-drawer` to toggle (or report the
 * empty state of) the low-relevance triage drawer while respecting IME
 * composition, editable inputs, and active modal/popover overlays.
 */
export function useTriageDrawerShortcut({
  enabled,
  onToggle,
}: UseTriageDrawerShortcutOptions): void {
  const onToggleRef = useRef(onToggle);
  onToggleRef.current = onToggle;

  useEffect(() => {
    if (!enabled) return;

    const handleToggle = () => {
      onToggleRef.current();
    };

    const onKey = (e: KeyboardEvent) => {
      if (isComposingKey(e)) return;
      if (
        !e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.shiftKey ||
        e.code !== "KeyD"
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.isContentEditable ||
          ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
      ) {
        return;
      }
      if (hasActiveOverlay()) return;
      e.preventDefault();
      handleToggle();
    };

    window.addEventListener("keydown", onKey);
    window.addEventListener("papr:triage-toggle-drawer", handleToggle);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("papr:triage-toggle-drawer", handleToggle);
    };
  }, [enabled]);
}
