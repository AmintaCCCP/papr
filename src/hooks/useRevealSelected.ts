import { type RefObject, useEffect, useRef, useState } from "react";

/**
 * Stand down an active programmatic scroll-reveal as soon as the user
 * interacts with the scroll container (wheel, pointerdown, keydown), or after
 * a safety timeout in case row measurements never settle.
 */
export function useReleaseRevealOnInteract(
  scrollRef: RefObject<HTMLElement | null>,
  active: boolean | number | null | undefined,
  onRelease: () => void,
  timeoutMs = 3000,
): void {
  const onReleaseRef = useRef(onRelease);
  onReleaseRef.current = onRelease;

  useEffect(() => {
    if (active == null || active === false) return;
    const el = scrollRef.current;
    if (!el) return;
    const release = () => onReleaseRef.current();
    el.addEventListener("wheel", release, { passive: true });
    el.addEventListener("pointerdown", release, { passive: true });
    el.addEventListener("keydown", release);
    const timer = window.setTimeout(release, timeoutMs);
    return () => {
      el.removeEventListener("wheel", release);
      el.removeEventListener("pointerdown", release);
      el.removeEventListener("keydown", release);
      window.clearTimeout(timer);
    };
  }, [active, scrollRef, timeoutMs]);
}

/**
 * Keep the selected row of one virtualized list in view.
 *
 * The topic sub-views have no backend "locate" query of their own (the
 * generic list's `article_index` would scroll the hidden list behind them),
 * so each scrolls its own rows. A selection change arms the reveal; while the
 * row isn't in the loaded window (or rows are still being measured) the effect
 * re-runs on index/total-size changes, and `align: "auto"` only scrolls when
 * the row isn't already fully visible. Anything the user does to the list
 * stands the reveal down, and a deadline releases it in case the size never
 * settles.
 */
export function useRevealSelected(
  scrollRef: RefObject<HTMLElement | null>,
  selectedId: number | null | undefined,
  index: number,
  totalSize: number,
  scrollToIndex: (i: number, opts: { align: "auto" }) => void,
) {
  const [reveal, setReveal] = useState<number | null>(null);
  const armedFor = useRef<number | null>(null);
  // The virtualizer's scrollToIndex is re-created every render; reading it
  // through a ref keeps the scroll effect keyed on the row and size only.
  const scrollToIndexRef = useRef(scrollToIndex);
  scrollToIndexRef.current = scrollToIndex;

  useEffect(() => {
    if (selectedId == null || armedFor.current === selectedId) return;
    armedFor.current = selectedId;
    setReveal(selectedId);
  }, [selectedId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    if (reveal == null || index < 0) return;
    scrollToIndexRef.current(index, { align: "auto" });
  }, [reveal, index, totalSize]);

  useReleaseRevealOnInteract(scrollRef, reveal, () => setReveal(null));
}
