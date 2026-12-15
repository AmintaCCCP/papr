// Keyboard support for floating `role="menu"` popovers, shared by every menu
// in the app (`ContextMenu`, `SendToMenu`, `ExportMenu`). Without it, opening
// a menu with the keyboard left focus nowhere, arrow keys did nothing, and
// closing dropped focus to `<body>`. The hook:
//   - moves focus to the first enabled `[role="menuitem"]` on open,
//   - restores focus to the trigger element on close,
//   - returns an `onKeyDown` handler for Arrow / Home / End navigation
//     (Enter / Space activation is left to the items' native <button>).

import {
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
} from "react";

export interface UseMenuKeyboardOptions {
  /** Keep any active DOM text selection intact by skipping auto-focus on mount
   *  and focus restoration on unmount. */
  preserveSelection?: boolean;
}

// Tracks native keyboard events already handled by React's `onKeyDown` so the
// `window` fallback listener never processes the same keypress twice.
const handledEvents = new WeakSet<Event>();

// Only the most recently opened menu handles the window-level keys. Every
// menu is mounted by its own trigger, so several can coexist (a reader
// context menu while the send-to menu is still open); without this the
// background menu would also move focus for the same keypress.
let activeMenuToken: symbol | null = null;

/**
 * @param ref   the menu container element.
 * @param ready when false the menu items have not rendered yet (e.g. an async
 *              load is pending) — focus is moved in only once it flips true.
 *              Defaults to true for menus whose items are present immediately.
 */
export function useMenuKeyboard(
  ref: RefObject<HTMLElement | null>,
  ready: boolean = true,
  options: UseMenuKeyboardOptions = {},
) {
  const preserveSelection = options.preserveSelection ?? false;
  const preserveRef = useRef(preserveSelection);
  preserveRef.current = preserveSelection;

  // Restore focus to the trigger element when the menu unmounts, unless we
  // are preserving an active DOM text selection (refocusing can clear it).
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    if (preserveSelection) return;
    const trigger = document.activeElement as HTMLElement | null;
    return () => {
      if (!preserveRef.current) trigger?.focus?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Focus the first enabled menu item once the items are on screen.
  useEffect(() => {
    if (!ready || preserveSelection) return;
    const items =
      ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]');
    const first = Array.from(items ?? []).find(
      (el) => !(el as HTMLButtonElement).disabled,
    );
    (first ?? items?.[0])?.focus();
  }, [ref, ready, preserveSelection]);

  const handleKey = useCallback(
    (e: {
      key: string;
      defaultPrevented?: boolean;
      metaKey?: boolean;
      ctrlKey?: boolean;
      altKey?: boolean;
      preventDefault: () => void;
    }) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const all = Array.from(
        ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [],
      );
      const items = all.filter((el) => !(el as HTMLButtonElement).disabled);
      if (items.length === 0) return;
      const idx = items.indexOf(document.activeElement as HTMLElement);
      const focusAt = (i: number) => {
        e.preventDefault();
        items[(i + items.length) % items.length]?.focus();
      };
      switch (e.key) {
        case "ArrowDown":
          focusAt(idx + 1);
          break;
        case "ArrowUp":
          focusAt(idx < 0 ? -1 : idx - 1);
          break;
        case "Home":
          focusAt(0);
          break;
        case "End":
          focusAt(items.length - 1);
          break;
        case "Enter":
        case " ": {
          // The menu items are real <button>s, which already fire `click` on
          // Enter/Space natively. Synthesising another `click()` here would
          // run the action twice (e.g. exporting highlights to Notion twice).
          // Only forward the key to a non-natively-activatable element inside
          // this menu.
          const el = document.activeElement as HTMLElement | null;
          if (
            el &&
            ref.current?.contains(el) &&
            el.tagName !== "BUTTON" &&
            el.tagName !== "A"
          ) {
            e.preventDefault();
            el.click();
          }
          break;
        }
      }
    },
    [ref],
  );

  // When focus is not moved into the menu on open (e.g. preserveSelection),
  // listen on window so Arrow/Home/End/Enter navigation still works.
  useEffect(() => {
    if (!ready) return;
    const token = Symbol("menu");
    activeMenuToken = token;
    const isEditableOutsideMenu = (node: EventTarget | null): boolean => {
      const el = node instanceof HTMLElement ? node : null;
      if (!el || ref.current?.contains(el)) return false;
      return (
        el.isContentEditable ||
        ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName)
      );
    };
    const onWindowKeyDown = (e: globalThis.KeyboardEvent) => {
      if (activeMenuToken !== token) return;
      if (e.defaultPrevented) return;
      if (
        isEditableOutsideMenu(e.target) ||
        isEditableOutsideMenu(document.activeElement)
      ) {
        return;
      }
      if (handledEvents.has(e)) return;
      handledEvents.add(e);
      handleKey(e);
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => {
      if (activeMenuToken === token) activeMenuToken = null;
      window.removeEventListener("keydown", onWindowKeyDown);
    };
  }, [ready, handleKey, ref]);

  /** Arrow / Home / End / Enter navigation over the (enabled) menu items. */
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented) return;
    if (e.nativeEvent) handledEvents.add(e.nativeEvent);
    handleKey(e);
  };

  return onKeyDown;
}
