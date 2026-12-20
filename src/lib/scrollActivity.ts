const SCROLLING_CLASS = "is-scrolling";
const DEFAULT_IDLE_MS = 900;

/**
 * Attach a capture-phase passive `scroll` listener that marks actively
 * scrolling containers with `.is-scrolling` and removes the class after an
 * idle delay. Paired with CSS scrollbar rules, this keeps thin scrollbars
 * invisible at rest and reveals them only while scrolling.
 */
export function initScrollActivity(
  target: EventTarget = document,
  idleMs = DEFAULT_IDLE_MS,
): () => void {
  const timers = new Map<Element, number>();

  const onScroll = (event: Event) => {
    let el: Element | null = null;
    if (event.target instanceof Element) {
      el = event.target;
    } else if (event.target === document && document.scrollingElement) {
      el = document.scrollingElement;
    }
    if (!el) return;

    el.classList.add(SCROLLING_CLASS);
    const prev = timers.get(el);
    if (prev !== undefined) {
      window.clearTimeout(prev);
    }
    const activeEl = el;
    const timerId = window.setTimeout(() => {
      activeEl.classList.remove(SCROLLING_CLASS);
      timers.delete(activeEl);
    }, idleMs);
    timers.set(activeEl, timerId);
  };

  target.addEventListener("scroll", onScroll, { capture: true, passive: true });
  return () => {
    target.removeEventListener("scroll", onScroll, { capture: true });
    // Cancel pending idle removals so a stale timer from this instance cannot
    // strip `.is-scrolling` from an element after a later re-init.
    for (const timerId of timers.values()) {
      window.clearTimeout(timerId);
    }
    timers.clear();
  };
}
