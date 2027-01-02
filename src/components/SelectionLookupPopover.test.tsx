// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import {
  buildLookupPrompt,
  clearAllLookupCache,
  formatLookupNote,
  MAX_LOOKUP_CHARS,
  truncateSelectionQuote,
} from "../lib/selectionLookup";
import type { AiContextRef, AiEvent } from "../types";
import SelectionLookupPopover from "./SelectionLookupPopover";

const mocks = vi.hoisted(() => ({
  aiGlobalChat:
    vi.fn<
      (
        runId: string,
        sessionId: number | null,
        contexts: AiContextRef[],
        history: unknown[],
        question: string,
        onToken: (ev: AiEvent) => void,
      ) => Promise<void>
    >(),
  aiChatAbort: vi.fn<(runId: string) => Promise<void>>(async () => {}),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    aiGlobalChat: mocks.aiGlobalChat,
    aiChatAbort: mocks.aiChatAbort,
  };
});

beforeEach(async () => {
  await i18n.changeLanguage("en");
  clearAllLookupCache();
  mocks.aiGlobalChat.mockReset();
  mocks.aiChatAbort.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  clearAllLookupCache();
});

describe("selectionLookup helpers", () => {
  it("truncates selections longer than MAX_LOOKUP_CHARS and reports metadata", () => {
    const short = truncateSelectionQuote("  hello world  ");
    expect(short).toEqual({
      text: "hello world",
      truncated: false,
      originalLength: 11,
    });

    const longStr = "a".repeat(MAX_LOOKUP_CHARS + 250);
    const cut = truncateSelectionQuote(longStr);
    expect(cut.truncated).toBe(true);
    expect(cut.text).toHaveLength(MAX_LOOKUP_CHARS);
    expect(cut.originalLength).toBe(MAX_LOOKUP_CHARS + 250);
  });

  it("builds distinct prompts for translate and explain modes and formats notes", () => {
    const translatePrompt = buildLookupPrompt(
      "translate",
      "ephemeral state",
      "Systems Notes",
      "zh",
      "en",
    );
    expect(translatePrompt).toContain("Simplified Chinese");
    expect(translatePrompt).toContain("ephemeral state");

    const explainPrompt = buildLookupPrompt(
      "explain",
      "ephemeral state",
      "Systems Notes",
      "zh",
      "en",
    );
    expect(explainPrompt).toContain("context of the article");
    expect(explainPrompt).toContain("Systems Notes");

    expect(formatLookupNote("translate", "临时状态", "en")).toBe(
      "[Translation] 临时状态",
    );
    expect(formatLookupNote("explain", "Short-lived memory.", "en")).toBe(
      "[Context] Short-lived memory.",
    );
  });
});

describe("SelectionLookupPopover", () => {
  it("streams translation with sessionId=null, caches per mode, and reuses cache on tab switch", async () => {
    mocks.aiGlobalChat.mockImplementation(
      async (_runId, _sessionId, _ctx, _hist, question, onToken) => {
        if (question.includes("Translate")) {
          onToken({ type: "delta", data: "Hello " });
          onToken({ type: "delta", data: "world" });
          onToken({ type: "done" });
        } else {
          onToken({ type: "delta", data: "Greeting in context." });
          onToken({ type: "done" });
        }
      },
    );

    const onClose = vi.fn();
    const onSaveAsNote = vi.fn(async () => {});
    const onContinueInChat = vi.fn();

    const { container, getByRole } = render(
      <SelectionLookupPopover
        articleId={42}
        articleTitle="Test Article"
        quote="Bonjour le monde"
        anchorPos={{ x: 200, y: 180 }}
        initialMode="translate"
        onClose={onClose}
        onSaveAsNote={onSaveAsNote}
        onContinueInChat={onContinueInChat}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector(".sel-lookup-result")?.textContent).toBe(
        "Hello world",
      );
    });

    // Verify ephemeral call: sessionId === null and selection context attached
    expect(mocks.aiGlobalChat).toHaveBeenCalledTimes(1);
    expect(mocks.aiGlobalChat.mock.calls[0][1]).toBeNull();
    expect(mocks.aiGlobalChat.mock.calls[0][2]).toEqual([
      {
        kind: "selection",
        articleId: 42,
        title: "Test Article",
        quote: "Bonjour le monde",
      },
    ]);

    // Switch to Explain tab -> triggers explain call
    fireEvent.click(getByRole("tab", { name: "Explain in context" }));
    await waitFor(() => {
      expect(container.querySelector(".sel-lookup-result")?.textContent).toBe(
        "Greeting in context.",
      );
    });
    expect(mocks.aiGlobalChat).toHaveBeenCalledTimes(2);

    // Switch back to Translate tab -> hits cache without a third API call
    fireEvent.click(getByRole("tab", { name: "Translate" }));
    await waitFor(() => {
      expect(container.querySelector(".sel-lookup-result")?.textContent).toBe(
        "Hello world",
      );
    });
    expect(mocks.aiGlobalChat).toHaveBeenCalledTimes(2);
  });

  it("shows truncation notice when quote exceeds 1500 chars and sends truncated text", async () => {
    mocks.aiGlobalChat.mockImplementation(
      async (_runId, _sessionId, _ctx, _hist, _q, onToken) => {
        onToken({ type: "delta", data: "Truncated result" });
        onToken({ type: "done" });
      },
    );

    const longQuote = "x".repeat(MAX_LOOKUP_CHARS + 120);
    const { container } = render(
      <SelectionLookupPopover
        articleId={7}
        articleTitle="Long Post"
        quote={longQuote}
        anchorPos={{ x: 200, y: 200 }}
        initialMode="explain"
        onClose={vi.fn()}
        onSaveAsNote={vi.fn(async () => {})}
        onContinueInChat={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(container.querySelector(".sel-lookup-result")?.textContent).toBe(
        "Truncated result",
      );
    });
    expect(
      container.querySelector(".sel-lookup-truncated")?.textContent,
    ).toContain(String(MAX_LOOKUP_CHARS));
    expect(mocks.aiGlobalChat.mock.calls[0][2][0]).toEqual(
      expect.objectContaining({ quote: "x".repeat(MAX_LOOKUP_CHARS) }),
    );
  });

  it("aborts in-flight stream on mode switch, Escape, and regenerate", async () => {
    const callbacks: Array<(ev: AiEvent) => void> = [];
    const runIds: string[] = [];

    mocks.aiGlobalChat.mockImplementation(
      (runId, _sessionId, _ctx, _hist, _q, onToken) => {
        runIds.push(runId);
        callbacks.push(onToken);
        return new Promise<void>(() => {});
      },
    );

    const onClose = vi.fn();
    const { container, getByRole, getByLabelText } = render(
      <SelectionLookupPopover
        articleId={10}
        articleTitle="Streaming Article"
        quote="cache coherence"
        anchorPos={{ x: 240, y: 200 }}
        initialMode="translate"
        onClose={onClose}
        onSaveAsNote={vi.fn(async () => {})}
        onContinueInChat={vi.fn()}
      />,
    );

    await waitFor(() => expect(runIds).toHaveLength(1));

    // Switch mode while streaming -> aborts first run and ignores late deltas from it
    fireEvent.click(getByRole("tab", { name: "Explain in context" }));
    await waitFor(() => {
      expect(mocks.aiChatAbort).toHaveBeenCalledWith(runIds[0]);
      expect(runIds).toHaveLength(2);
    });

    await act(async () => {
      callbacks[0]({ type: "delta", data: "STALE DELTA" });
      callbacks[1]({ type: "delta", data: "Fresh explain" });
    });
    expect(container.querySelector(".sel-lookup-result")?.textContent).toBe(
      "Fresh explain",
    );

    // Click regenerate -> aborts run 2 and starts run 3
    fireEvent.click(getByLabelText("Regenerate"));
    await waitFor(() => {
      expect(mocks.aiChatAbort).toHaveBeenCalledWith(runIds[1]);
      expect(runIds).toHaveLength(3);
    });

    // Press Escape -> aborts run 3 and calls onClose
    fireEvent.keyDown(window, { key: "Escape" });
    expect(mocks.aiChatAbort).toHaveBeenCalledWith(runIds[2]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders error state with Retry and supports Copy, Save as note, and Continue in AI Chat", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    let attempt = 0;
    mocks.aiGlobalChat.mockImplementation(
      async (_runId, _sessionId, _ctx, _hist, _q, onToken) => {
        attempt += 1;
        if (attempt === 1) {
          onToken({ type: "error", data: "API key missing" });
        } else {
          onToken({ type: "delta", data: "Recovered explanation" });
          onToken({ type: "done" });
        }
      },
    );

    const onSaveAsNote = vi.fn(async () => {});
    const onContinueInChat = vi.fn();

    const { getByRole, getByText } = render(
      <SelectionLookupPopover
        articleId={15}
        articleTitle="Retry Article"
        quote="backpressure"
        anchorPos={{ x: 220, y: 200 }}
        initialMode="explain"
        onClose={vi.fn()}
        onSaveAsNote={onSaveAsNote}
        onContinueInChat={onContinueInChat}
      />,
    );

    await waitFor(() => {
      expect(getByRole("alert").textContent).toContain("API key missing");
    });

    fireEvent.click(getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(getByText("Recovered explanation")).toBeTruthy();
    });

    fireEvent.click(getByRole("button", { name: "Copy" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("Recovered explanation");
    });

    fireEvent.click(getByRole("button", { name: "Save as note" }));
    await waitFor(() => {
      expect(onSaveAsNote).toHaveBeenCalledWith(
        "explain",
        "Recovered explanation",
      );
    });

    fireEvent.click(getByRole("button", { name: "Continue in AI Chat" }));
    expect(onContinueInChat).toHaveBeenCalledTimes(1);
  });

  it("supports roving tabIndex, Arrow/Home/End keyboard navigation, and tabpanel linkage", async () => {
    mocks.aiGlobalChat.mockImplementation(
      async (_runId, _sessionId, _ctx, _hist, _q, onToken) => {
        onToken({ type: "delta", data: "Result" });
        onToken({ type: "done" });
      },
    );

    const { getByRole } = render(
      <SelectionLookupPopover
        articleId={11}
        articleTitle="Tabs Test"
        quote="hello"
        anchorPos={{ x: 200, y: 200 }}
        initialMode="translate"
        onClose={vi.fn()}
        onSaveAsNote={vi.fn(async () => {})}
        onContinueInChat={vi.fn()}
      />,
    );

    const tablist = getByRole("tablist");
    const translateTab = getByRole("tab", { name: "Translate" });
    const explainTab = getByRole("tab", { name: "Explain in context" });
    const panel = getByRole("tabpanel");

    expect(translateTab.getAttribute("tabindex")).toBe("0");
    expect(explainTab.getAttribute("tabindex")).toBe("-1");
    expect(panel.id).toBe(translateTab.getAttribute("aria-controls"));
    expect(panel.getAttribute("aria-labelledby")).toBe(translateTab.id);

    translateTab.focus();
    fireEvent.keyDown(tablist, { key: "ArrowRight" });
    await waitFor(() => {
      expect(explainTab.getAttribute("aria-selected")).toBe("true");
      expect(explainTab.getAttribute("tabindex")).toBe("0");
      expect(translateTab.getAttribute("tabindex")).toBe("-1");
      expect(document.activeElement).toBe(explainTab);
      expect(panel.getAttribute("aria-labelledby")).toBe(explainTab.id);
    });

    fireEvent.keyDown(tablist, { key: "Home" });
    await waitFor(() => {
      expect(translateTab.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(translateTab);
      expect(panel.getAttribute("aria-labelledby")).toBe(translateTab.id);
    });
  });
});
