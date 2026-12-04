// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  if (
    typeof globalThis.localStorage === "undefined" ||
    typeof globalThis.localStorage?.getItem !== "function"
  ) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, String(v)),
        removeItem: (k: string) => void store.delete(k),
        clear: () => store.clear(),
      },
    });
  }
});

const h = vi.hoisted(() => ({ preview: vi.fn() }));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return { ...actual, topicPreviewMatches: h.preview };
});

import TopicEditorDialog from "./TopicEditorDialog";

const noMatches = {
  totalMatches: 0,
  tagMatches: 0,
  vectorOnlyMatches: 0,
  hasVectorEngine: true,
  sampleTitles: [],
};

describe("TopicEditorDialog", () => {
  beforeEach(() => {
    h.preview.mockReset();
    h.preview.mockResolvedValue(noMatches);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("runs one preview per typing pause and none for a colour change", async () => {
    vi.useFakeTimers();
    const { container } = render(<TopicEditorDialog onSaved={() => {}} onClose={() => {}} />);
    const nameInput = container.querySelector<HTMLInputElement>(".topic-dialog-body input")!;

    for (const value of ["A", "AI", "AI A", "AI Agent"]) {
      fireEvent.change(nameInput, { target: { value } });
    }
    await vi.advanceTimersByTimeAsync(450);
    // Every keystroke re-arms the debounce; only the settled text is ranked.
    expect(h.preview).toHaveBeenCalledTimes(1);

    fireEvent.click(container.querySelectorAll(".hl-swatch")[2]);
    await vi.advanceTimersByTimeAsync(450);
    // Colour does not change the match set, so it must not re-rank the window.
    expect(h.preview).toHaveBeenCalledTimes(1);
  });

  it("uses the settings shell, a fixed preview slot and the close button", () => {
    const { container } = render(<TopicEditorDialog onSaved={() => {}} onClose={() => {}} />);
    // Reserved even with no result yet: the dialog must not resize as the
    // preview fills in.
    expect(container.querySelector(".topic-dialog .topic-preview")).not.toBeNull();
    // Same shell as the Settings dialog: header + close button + scroll body.
    expect(container.querySelector(".settings-header h2")).not.toBeNull();
    expect(container.querySelector(".settings-close")).not.toBeNull();
    expect(container.querySelector(".settings-scroll.topic-dialog-body")).not.toBeNull();
  });
});
