// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { memo, type RefObject, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ReaderFindBar from "./ReaderFindBar";

const StaticBody = memo(function StaticBody({
  bodyRef,
}: {
  bodyRef: RefObject<HTMLDivElement | null>;
}) {
  return (
    <div ref={bodyRef} className="article-body">
      <p>
        Quiet Paper reading with <mark data-hl="1">Paper</mark> notes.
      </p>
      <p className="papr-bilingual-tr">安静纸面阅读与 paper 批注。</p>
    </div>
  );
});

function Harness({
  initialQuery = "",
  onClose = vi.fn(),
}: {
  initialQuery?: string;
  onClose?: () => void;
}) {
  const [query, setQuery] = useState(initialQuery);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  return (
    <div ref={scrollRef} className="reader-scroll">
      <ReaderFindBar
        query={query}
        onQueryChange={setQuery}
        caseSensitive={caseSensitive}
        onToggleCaseSensitive={() => setCaseSensitive((v) => !v)}
        focusTrigger={1}
        bodyRef={bodyRef}
        scrollRef={scrollRef}
        contentRevision="rev-1"
        language="zh-CN"
        onClose={onClose}
      />
      <StaticBody bodyRef={bodyRef} />
    </div>
  );
}

describe("ReaderFindBar", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("debounces input, highlights matches, wraps navigation on Enter/Shift+Enter, toggles case, and clears on Esc", () => {
    const onClose = vi.fn();
    const { getByTestId, container } = render(<Harness onClose={onClose} />);
    const input = getByTestId("reader-find-input") as HTMLInputElement;
    const count = getByTestId("reader-find-count");

    expect(count.textContent).toBe("0/0");
    expect(
      (getByTestId("reader-find-next") as HTMLButtonElement).disabled,
    ).toBe(true);

    fireEvent.change(input, { target: { value: "paper" } });
    act(() => {
      vi.advanceTimersByTime(130);
    });

    // Matches "Paper", "Paper" (inside mark[data-hl]), and "paper" (bilingual block)
    expect(count.textContent).toBe("1/3");
    expect(
      container.querySelectorAll('mark[data-reader-find="1"]'),
    ).toHaveLength(3);

    // Enter advances; wraps around after 3 -> 1
    fireEvent.keyDown(input, { key: "Enter" });
    expect(count.textContent).toBe("2/3");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(count.textContent).toBe("3/3");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(count.textContent).toBe("1/3");

    // Shift+Enter wraps backwards 1 -> 3
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(count.textContent).toBe("3/3");

    // Case-sensitive toggle narrows "paper" to 1 match
    fireEvent.click(getByTestId("reader-find-case"));
    expect(count.textContent).toBe("1/1");

    // IME composing Enter is ignored
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(count.textContent).toBe("1/1");

    // Escape closes and unwraps highlights while preserving user mark[data-hl]
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(
      container.querySelectorAll('mark[data-reader-find="1"]'),
    ).toHaveLength(0);
    expect(container.querySelector('mark[data-hl="1"]')?.textContent).toBe(
      "Paper",
    );
  });

  it("stops single-key shortcuts from bubbling out of the find bar", () => {
    const windowSpy = vi.fn();
    window.addEventListener("keydown", windowSpy);
    const { getByTestId } = render(<Harness />);
    const input = getByTestId("reader-find-input");
    fireEvent.keyDown(input, { key: "j" });
    fireEvent.keyDown(input, { key: "f" });
    expect(windowSpy).not.toHaveBeenCalled();
    window.removeEventListener("keydown", windowSpy);
  });
});
