// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  preview: vi.fn(),
  suggest: vi.fn(),
  createTopic: vi.fn(),
  updateTopic: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    topicPreviewMatches: h.preview,
    topicSuggestTags: h.suggest,
    createTopic: h.createTopic,
    updateTopic: h.updateTopic,
  };
});

import type { Topic } from "../types";
import TopicEditorDialog from "./TopicEditorDialog";

const noMatches = {
  totalMatches: 0,
  tagMatches: 0,
  vectorOnlyMatches: 0,
  hasVectorEngine: true,
  sampleTitles: [],
};

const suggestions = [
  {
    tagNorm: "rust",
    tagDisplay: "Rust",
    articleCount: 12,
    lastUsedAt: "2026-03-01T00:00:00Z",
    coOccurringCount: 0,
  },
  {
    tagNorm: "sqlite",
    tagDisplay: "SQLite",
    articleCount: 9,
    lastUsedAt: "2026-02-01T00:00:00Z",
    coOccurringCount: 0,
  },
];

function makeTopic(seedTags: string[], mutedTags: string[] = []): Topic {
  return {
    id: 1,
    name: "Rust",
    description: "",
    color: "clay",
    seedTags,
    mutedTags,
    threshold: 0.6,
    pinned: true,
    position: 0,
    articleCount: 0,
    unreadCount: 0,
    milestoneCount: 0,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

describe("TopicEditorDialog", () => {
  beforeEach(() => {
    h.preview.mockReset();
    h.preview.mockResolvedValue(noMatches);
    h.suggest.mockReset();
    h.suggest.mockResolvedValue([]);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("runs one preview per typing pause and none for a colour change", async () => {
    vi.useFakeTimers();
    const { container } = render(
      <TopicEditorDialog onSaved={() => {}} onClose={() => {}} />,
    );
    const nameInput = container.querySelector<HTMLInputElement>(
      ".topic-dialog-body input",
    )!;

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
    const { container } = render(
      <TopicEditorDialog onSaved={() => {}} onClose={() => {}} />,
    );
    // Reserved even with no result yet: the dialog must not resize as the
    // preview fills in.
    expect(
      container.querySelector(".topic-dialog .topic-preview"),
    ).not.toBeNull();
    // Same shell as the Settings dialog: header + close button + scroll body.
    expect(container.querySelector(".settings-header h2")).not.toBeNull();
    expect(container.querySelector(".settings-close")).not.toBeNull();
    expect(
      container.querySelector(".settings-scroll.topic-dialog-body"),
    ).not.toBeNull();
  });

  it("queries the tag table once per typing pause", async () => {
    vi.useFakeTimers();
    h.suggest.mockResolvedValue(suggestions);
    const { container } = render(
      <TopicEditorDialog onSaved={() => {}} onClose={() => {}} />,
    );
    await vi.advanceTimersByTimeAsync(0);
    // The dialog opens on the library's most-used tags.
    expect(h.suggest).toHaveBeenCalledTimes(1);
    expect(h.suggest).toHaveBeenLastCalledWith(undefined, [], 40);

    const search = container.querySelector<HTMLInputElement>(
      ".topic-tag-search input",
    )!;
    for (const value of ["r", "ru", "rus", "rust"]) {
      fireEvent.change(search, { target: { value } });
    }
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(h.suggest).toHaveBeenCalledTimes(2);
    expect(h.suggest).toHaveBeenLastCalledWith("rust", [], 40);
  });

  it("picks a tag from the list and removes it from the chips", async () => {
    vi.useFakeTimers();
    h.suggest.mockResolvedValue(suggestions);
    const { container } = render(
      <TopicEditorDialog onSaved={() => {}} onClose={() => {}} />,
    );
    await vi.advanceTimersByTimeAsync(0);

    fireEvent.click(
      container.querySelector<HTMLButtonElement>("#topic-tag-option-rust")!,
    );
    expect(
      container.querySelector(".topic-dialog-tags .tag")?.textContent,
    ).toContain("Rust");
    // The picked tag is part of the next query: it decides co-occurrence.
    await vi.advanceTimersByTimeAsync(0);
    expect(h.suggest).toHaveBeenLastCalledWith(undefined, ["rust"], 40);

    fireEvent.click(
      container.querySelector<HTMLButtonElement>(
        ".topic-dialog-tags .tag button",
      )!,
    );
    expect(container.querySelector(".topic-dialog-tags .tag")).toBeNull();
  });

  it("falls back to a custom tag when no existing tag matches", async () => {
    vi.useFakeTimers();
    const { container } = render(
      <TopicEditorDialog onSaved={() => {}} onClose={() => {}} />,
    );
    await vi.advanceTimersByTimeAsync(0);

    const search = container.querySelector<HTMLInputElement>(
      ".topic-tag-search input",
    )!;
    fireEvent.change(search, { target: { value: "#EdgeCase" } });
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(container.querySelector(".topic-tag-empty")?.textContent).toContain(
      "No matching",
    );

    fireEvent.keyDown(search, { key: "Enter" });
    const chips = container.querySelectorAll(".topic-dialog-tags .tag");
    expect(chips).toHaveLength(1);
    expect(chips[0].textContent).toContain("EdgeCase");
  });

  it("disables unselected suggestions once the seed cap is reached", async () => {
    vi.useFakeTimers();
    h.suggest.mockResolvedValue(suggestions);
    const seeds = Array.from({ length: 20 }, (_, i) => `seed${i}`);
    const { container } = render(
      <TopicEditorDialog
        topic={makeTopic(seeds)}
        onSaved={() => {}}
        onClose={() => {}}
      />,
    );
    await vi.advanceTimersByTimeAsync(0);

    const option = container.querySelector<HTMLButtonElement>(
      "#topic-tag-option-rust",
    )!;
    expect(option.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(option);
    expect(container.querySelectorAll(".topic-dialog-tags .tag")).toHaveLength(
      20,
    );
    expect(container.textContent).toContain("Up to 20 seed tags");
  });

  it("closes itself and opens Semantic Search settings when clicking Turn on", async () => {
    vi.useFakeTimers();
    h.preview.mockResolvedValue({
      ...noMatches,
      hasVectorEngine: false,
    });
    const onClose = vi.fn();
    const received: unknown[] = [];
    const onOpen = (e: Event) => received.push((e as CustomEvent).detail);
    window.addEventListener("papr:open-settings", onOpen);
    try {
      const { container } = render(
        <TopicEditorDialog onSaved={() => {}} onClose={onClose} />,
      );
      const nameInput = container.querySelector<HTMLInputElement>(
        ".topic-dialog-body input",
      )!;
      fireEvent.change(nameInput, { target: { value: "AI Agents" } });
      await act(() => vi.advanceTimersByTimeAsync(450));

      const cta = container.querySelector<HTMLButtonElement>(".link-btn")!;
      expect(cta).not.toBeNull();
      fireEvent.click(cta);

      expect(onClose).toHaveBeenCalledTimes(1);
      expect(received).toEqual(["semantic"]);
    } finally {
      window.removeEventListener("papr:open-settings", onOpen);
    }
  });

  it("formats structured Tauri errors with errorText instead of [object Object]", async () => {
    h.createTopic.mockRejectedValueOnce({
      code: "database",
      detail: "UNIQUE constraint failed",
    });
    const { container, findByRole } = render(
      <TopicEditorDialog onSaved={() => {}} onClose={() => {}} />,
    );
    const nameInput = container.querySelector<HTMLInputElement>(
      ".topic-dialog-body input",
    )!;
    fireEvent.change(nameInput, { target: { value: "Rust" } });
    fireEvent.click(
      container.querySelector<HTMLButtonElement>(".s-btn.primary")!,
    );

    const alert = await findByRole("alert");
    expect(alert.textContent).not.toContain("[object Object]");
    expect(alert.textContent).toContain("UNIQUE constraint failed");
  });

  it("hydrates existing mutedTags, supports adding/removing via Enter, comma, Backspace, and quick mute suggestions", async () => {
    vi.useFakeTimers();
    const existing = makeTopic(["rust"], ["Sponsored", "hiring"]);
    h.updateTopic.mockResolvedValue({
      ...existing,
      mutedTags: ["sponsored", "promotion", "weekly-digest"],
    });
    const onSaved = vi.fn();

    const { container } = render(
      <TopicEditorDialog
        topic={existing}
        onSaved={onSaved}
        onClose={() => {}}
      />,
    );
    await vi.advanceTimersByTimeAsync(0);

    // Existing muted tags are hydrated and normalized
    const initialChips = container.querySelectorAll(".topic-muted-chip");
    expect(initialChips).toHaveLength(2);
    expect(initialChips[0].getAttribute("data-muted-tag")).toBe("sponsored");
    expect(initialChips[1].getAttribute("data-muted-tag")).toBe("hiring");

    const mutedInput =
      container.querySelector<HTMLInputElement>(".topic-muted-input")!;

    // Backspace on empty input removes last muted tag ("hiring")
    fireEvent.keyDown(mutedInput, { key: "Backspace" });
    expect(container.querySelectorAll(".topic-muted-chip")).toHaveLength(1);

    // Add via Enter and via comma
    fireEvent.change(mutedInput, { target: { value: " #Promotion " } });
    fireEvent.keyDown(mutedInput, { key: "Enter" });
    expect(
      container.querySelector('[data-muted-tag="promotion"]'),
    ).not.toBeNull();

    // Quick mute suggestion adds tag and hides itself once added
    const quickBtn = container.querySelector<HTMLButtonElement>(
      '[data-muted-suggestion="weekly-digest"]',
    )!;
    expect(quickBtn).not.toBeNull();
    fireEvent.click(quickBtn);
    expect(
      container.querySelector('[data-muted-tag="weekly-digest"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-muted-suggestion="weekly-digest"]'),
    ).toBeNull();

    // Debounced preview receives updated mutedTags
    await act(() => vi.advanceTimersByTimeAsync(450));
    expect(h.preview).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mutedTags: ["sponsored", "promotion", "weekly-digest"],
      }),
    );

    // Saving passes normalized deduplicated mutedTags to updateTopic
    await act(async () => {
      fireEvent.click(
        container.querySelector<HTMLButtonElement>(".s-btn.primary")!,
      );
    });
    expect(h.updateTopic).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        seedTags: ["rust"],
        mutedTags: ["sponsored", "promotion", "weekly-digest"],
      }),
    );
  });

  it("prevents seed/muted tag conflicts by moving the conflicting tag and showing a status notice", async () => {
    vi.useFakeTimers();
    const { container } = render(
      <TopicEditorDialog
        topic={makeTopic(["rust", "ai"], [])}
        onSaved={() => {}}
        onClose={() => {}}
      />,
    );
    await vi.advanceTimersByTimeAsync(0);

    // Adding "ai" as a muted tag removes it from seedTags and shows a notice
    const mutedInput =
      container.querySelector<HTMLInputElement>(".topic-muted-input")!;
    fireEvent.change(mutedInput, { target: { value: "AI," } });

    expect(container.querySelector('[data-muted-tag="ai"]')).not.toBeNull();
    const seedTexts = Array.from(
      container.querySelectorAll(".topic-dialog-tags .tag"),
    ).map((el) => el.textContent);
    expect(seedTexts.some((t) => t?.includes("#ai"))).toBe(false);
    expect(container.querySelector(".topic-muted-conflict")).not.toBeNull();

    // Preview shows excluded delta when baseline count drops
    h.preview.mockResolvedValueOnce({
      totalMatches: 8,
      tagMatches: 8,
      vectorOnlyMatches: 0,
      hasVectorEngine: true,
      sampleTitles: [],
    });
    await act(() => vi.advanceTimersByTimeAsync(450));
    expect(
      container.querySelector('[data-testid="topic-muted-preview-badge"]'),
    ).not.toBeNull();
  });

  it("keeps a muted tag when the seed list is already at the limit", async () => {
    vi.useFakeTimers();
    const seedTags = Array.from({ length: 20 }, (_, i) => `seed-${i}`);
    const { container } = render(
      <TopicEditorDialog
        topic={makeTopic(seedTags, ["promo"])}
        onSaved={() => {}}
        onClose={() => {}}
      />,
    );
    await vi.advanceTimersByTimeAsync(0);

    const tagSearch = container.querySelector<HTMLInputElement>(
      ".topic-tag-search input",
    )!;
    fireEvent.change(tagSearch, { target: { value: "promo" } });
    fireEvent.keyDown(tagSearch, { key: "Enter" });

    // Seed list was full, so "promo" must stay in muted tags rather than vanish.
    expect(container.querySelector('[data-muted-tag="promo"]')).not.toBeNull();
    const seedTexts = Array.from(
      container.querySelectorAll(".topic-dialog-tags .tag"),
    ).map((el) => el.textContent);
    expect(seedTexts.some((t) => t?.includes("#promo"))).toBe(false);
    expect(seedTexts).toHaveLength(20);
  });
});
