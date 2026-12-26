// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import i18n from "../i18n";
import type { Feed, Topic, TopicHealthReport } from "../types";

const h = vi.hoisted(() => ({
  listFolders: vi.fn(async () => []),
  listCustomScripts: vi.fn(async () => ({
    enabled: true,
    scriptsDir: "/tmp/scripts",
    scripts: [{ name: "my-script.py", path: "/tmp/scripts/my-script.py" }],
  })),
  addNewsletterSource: vi.fn(),
  previewCustomScriptFeed: vi.fn(),
  addCustomScriptFeed: vi.fn(),
  getCustomScriptConfig: vi.fn(async () => ({
    scriptName: "my-script.py",
    args: null,
    timeoutSecs: 30,
  })),
  getHtmlSelectorRecipe: vi.fn(async () => ({
    targetUrl: "https://example.com/news",
    itemSelector: "article",
    titleSelector: "h2",
    linkSelector: null,
    summarySelector: null,
    dateSelector: null,
    imageSelector: null,
    linkAttr: null,
  })),
  previewHtmlSelectorFeed: vi.fn(),
  topicGetHealth: vi.fn(),
  listTopics: vi.fn<() => Promise<Topic[]>>(async () => []),
  updateTopic: vi.fn(async () => ({})),
  topicPreviewMatches: vi.fn(async () => ({
    totalMatches: 0,
    tagMatches: 0,
    vectorOnlyMatches: 0,
    sampleTitles: [],
    hasVectorEngine: true,
  })),
  topicSuggestTags: vi.fn(async () => []),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listFolders: h.listFolders,
    listCustomScripts: h.listCustomScripts,
    addNewsletterSource: h.addNewsletterSource,
    previewCustomScriptFeed: h.previewCustomScriptFeed,
    addCustomScriptFeed: h.addCustomScriptFeed,
    getCustomScriptConfig: h.getCustomScriptConfig,
    getHtmlSelectorRecipe: h.getHtmlSelectorRecipe,
    previewHtmlSelectorFeed: h.previewHtmlSelectorFeed,
    topicGetHealth: h.topicGetHealth,
    listTopics: h.listTopics,
    updateTopic: h.updateTopic,
    topicPreviewMatches: h.topicPreviewMatches,
    topicSuggestTags: h.topicSuggestTags,
    refreshTray: vi.fn(async () => {}),
  };
});

import AddFeedDialog from "./AddFeedDialog";
import EditFeedDialog from "./EditFeedDialog";
import TopicEditorDialog, {
  clampTopicThreshold,
  TOPIC_SENSITIVITY_DEFAULT,
  TOPIC_SENSITIVITY_MAX,
  TOPIC_SENSITIVITY_MIN,
  TOPIC_SENSITIVITY_STEP,
} from "./TopicEditorDialog";
import TopicHealthDialog from "./TopicHealthDialog";

const LEGACY_TOPIC: Topic = {
  id: 7,
  name: "Agents",
  description: "",
  color: "clay",
  seedTags: ["ai"],
  mutedTags: [],
  threshold: 0.9,
  pinned: true,
  position: 0,
  articleCount: 12,
  unreadCount: 4,
  milestoneCount: 1,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const HEALTH_REPORT: TopicHealthReport = {
  topicId: 7,
  totalMatches: 12,
  tagMatches: 9,
  vectorOnlyMatches: 3,
  milestoneCount: 1,
  hasVectorEngine: true,
  topTags: [],
  mutedTags: [],
};

describe("AddFeedDialog, EditFeedDialog & Topic dialogs hardening", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    vi.clearAllMocks();
  });

  afterEach(cleanup);

  it("AddFeedDialog enables horizontal scroll on source tabs, renders visible Newsletter labels, and validates port & script timeout strictly", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container, getAllByRole, getByRole, getByLabelText, findByRole } =
      render(
        <QueryClientProvider client={qc}>
          <AddFeedDialog
            initialTab="newsletter"
            onClose={() => {}}
            onToast={() => {}}
          />
        </QueryClientProvider>,
      );

    // 10 tabs with horizontal scroll styles
    expect(getAllByRole("tab").length).toBe(10);
    const tabsWrap = container.querySelector<HTMLElement>(".add-source-tabs");
    const segBar = container.querySelector<HTMLElement>(".add-source-seg");
    expect(tabsWrap?.style.overflowX).toBe("auto");
    expect(tabsWrap?.style.maxWidth).toBe("100%");
    expect(segBar?.style.overflowX).toBe("auto");

    // 6 visible Newsletter labels
    const nlLabels = Array.from(
      container.querySelectorAll(".html-field-label"),
    ).map((el) => el.textContent);
    expect(nlLabels).toEqual([
      "Name",
      "IMAP host",
      "Port",
      "Username",
      "App password",
      "Mailbox folder",
    ]);

    // Fill required newsletter fields
    fireEvent.change(getByLabelText("IMAP host"), {
      target: { value: "imap.example.com" },
    });
    fireEvent.change(getByLabelText("Username"), {
      target: { value: "user@example.com" },
    });
    fireEvent.change(getByLabelText("App password"), {
      target: { value: "secret" },
    });

    const connectBtn = getByRole("button", { name: "Connect" });
    expect(connectBtn.hasAttribute("disabled")).toBe(false);

    // Invalid port disables Connect and shows alert
    const portInput = getByLabelText("Port");
    fireEvent.change(portInput, { target: { value: "70000" } });
    expect(portInput.getAttribute("aria-invalid")).toBe("true");
    expect(connectBtn.hasAttribute("disabled")).toBe(true);
    expect((await findByRole("alert")).textContent).toContain("Port");
    expect(h.addNewsletterSource).not.toHaveBeenCalled();

    // Decimal, scientific, and hex ports are also rejected
    for (const badPort of ["993.5", "1e2", "0x10", "+993"]) {
      fireEvent.change(portInput, { target: { value: badPort } });
      expect(portInput.getAttribute("aria-invalid")).toBe("true");
      expect(connectBtn.hasAttribute("disabled")).toBe(true);
    }

    // Switch to Script tab and test invalid timeout
    fireEvent.click(getByRole("tab", { name: "Custom Script" }));
    const timeoutInput = await waitFor(() => {
      const el = container.querySelector<HTMLInputElement>(
        'input[type="number"]',
      );
      if (!el) throw new Error("expected timeout number input");
      return el;
    });

    fireEvent.change(timeoutInput, { target: { value: "61" } });
    expect(timeoutInput.getAttribute("aria-invalid")).toBe("true");
    expect((await findByRole("alert")).textContent).toContain("1–60 seconds");
    expect(
      getByRole("button", { name: "Test & Preview" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(
      getByRole("button", { name: "Subscribe" }).hasAttribute("disabled"),
    ).toBe(true);
  });

  it("EditFeedDialog shows inline timeout alert and caps HTML preview header shown count at 5", async () => {
    const scriptFeed: Feed = {
      id: 1,
      title: "My Script",
      feedUrl: "script://my-script.py",
      siteUrl: null,
      description: "",
      faviconUrl: null,
      folderId: null,
      sourceType: "custom_script",
      unreadCount: 0,
      lastFetchedAt: null,
      fetchError: null,
      refreshIntervalMin: null,
      autoTranslate: false,
      openMode: null,
    };

    const qc1 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view1 = render(
      <QueryClientProvider client={qc1}>
        <EditFeedDialog
          feed={scriptFeed}
          onClose={() => {}}
          onToast={() => {}}
        />
      </QueryClientProvider>,
    );

    const timeoutInput = await view1.findByLabelText("Timeout (seconds)");
    await waitFor(() => {
      expect(
        view1.getByRole("button", { name: "Save" }).hasAttribute("disabled"),
      ).toBe(false);
    });

    fireEvent.change(timeoutInput, { target: { value: "90" } });
    expect(timeoutInput.getAttribute("aria-invalid")).toBe("true");
    expect((await view1.findByRole("alert")).textContent).toContain(
      "1–60 seconds",
    );
    expect(
      view1.getByRole("button", { name: "Save" }).hasAttribute("disabled"),
    ).toBe(true);

    fireEvent.change(timeoutInput, { target: { value: "25" } });
    expect(timeoutInput.getAttribute("aria-invalid")).toBe("false");
    expect(view1.queryByRole("alert")).toBeNull();
    expect(
      view1.getByRole("button", { name: "Save" }).hasAttribute("disabled"),
    ).toBe(false);

    cleanup();

    // HTML selector preview with 7 samples displays 5 in header
    const htmlFeed: Feed = {
      ...scriptFeed,
      id: 2,
      title: "HTML News",
      feedUrl: "https://example.com/news",
      sourceType: "html_selector",
    };
    h.previewHtmlSelectorFeed.mockResolvedValue({
      docUrl: "https://example.com/news",
      pageTitle: "HTML News",
      totalItems: 12,
      samples: Array.from({ length: 7 }, (_, i) => ({
        title: `Story ${i + 1}`,
        url: `https://example.com/news/${i + 1}`,
        summary: null,
        publishedAt: null,
        imageUrl: null,
      })),
      recipe: null,
    });

    const qc2 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view2 = render(
      <QueryClientProvider client={qc2}>
        <EditFeedDialog feed={htmlFeed} onClose={() => {}} onToast={() => {}} />
      </QueryClientProvider>,
    );

    const previewBtn = await view2.findByRole("button", {
      name: "Preview",
    });
    await waitFor(() => {
      expect(previewBtn.hasAttribute("disabled")).toBe(false);
    });
    fireEvent.click(previewBtn);

    await waitFor(() => {
      const countEl = view2.container.querySelector(".html-preview-count");
      expect(countEl?.textContent).toContain("5");
      expect(countEl?.textContent).toContain("12");
      expect(countEl?.textContent).not.toContain("7");
    });
  });

  it("aligns TopicEditorDialog and TopicHealthDialog sensitivity constants, clamps legacy 0.90, and commits on pointerUp / SLIDER_KEYS only", async () => {
    expect(TOPIC_SENSITIVITY_MIN).toBe(0.84);
    expect(TOPIC_SENSITIVITY_MAX).toBe(0.88);
    expect(TOPIC_SENSITIVITY_STEP).toBe(0.02);
    expect(clampTopicThreshold(Number.NaN)).toBe(TOPIC_SENSITIVITY_DEFAULT);
    expect(clampTopicThreshold(0.9)).toBe(TOPIC_SENSITIVITY_MAX);

    // Legacy 0.90 selects Strict in TopicEditorDialog
    const qc1 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const editor = render(
      <QueryClientProvider client={qc1}>
        <TopicEditorDialog
          topic={LEGACY_TOPIC}
          onSaved={() => {}}
          onClose={() => {}}
        />
      </QueryClientProvider>,
    );

    const strictBtn = editor.getByRole("button", { name: "Strict" });
    expect(strictBtn.getAttribute("aria-pressed")).toBe("true");
    cleanup();

    // Legacy 0.90 clamps to 0.88 in TopicHealthDialog; ignores Tab/Shift keyup; commits on pointerUp & ArrowLeft
    h.topicGetHealth.mockResolvedValue(HEALTH_REPORT);
    h.listTopics.mockResolvedValue([LEGACY_TOPIC]);

    const qc2 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const health = render(
      <QueryClientProvider client={qc2}>
        <TopicHealthDialog topicId={7} topicName="Agents" onClose={() => {}} />
      </QueryClientProvider>,
    );

    const slider = await health.findByRole("slider", { name: "Sensitivity" });
    await waitFor(() => {
      expect(slider.hasAttribute("disabled")).toBe(false);
    });
    expect(slider.getAttribute("id")).toBe("topic-health-sensitivity");
    expect(slider.getAttribute("max")).toBe("0.88");
    expect(slider.getAttribute("aria-valuemax")).toBe("0.88");
    expect(slider.getAttribute("aria-valuenow")).toBe("0.88");
    expect(slider.getAttribute("aria-valuetext")).toContain("Strict");

    // Tab and Shift keyUp must NOT trigger commitThreshold
    const initialListCalls = h.listTopics.mock.calls.length;
    fireEvent.keyUp(slider, { key: "Tab" });
    fireEvent.keyUp(slider, { key: "Shift" });
    expect(h.listTopics.mock.calls.length).toBe(initialListCalls);
    expect(h.updateTopic).not.toHaveBeenCalled();

    // PointerUp commits
    fireEvent.change(slider, { target: { value: "0.86" } });
    fireEvent.pointerUp(slider);
    await waitFor(() => {
      expect(h.updateTopic).toHaveBeenCalledWith(
        7,
        expect.objectContaining({ threshold: 0.86 }),
      );
    });

    // ArrowLeft keyUp commits
    fireEvent.change(slider, { target: { value: "0.84" } });
    fireEvent.keyUp(slider, { key: "ArrowLeft" });
    await waitFor(() => {
      expect(h.updateTopic).toHaveBeenCalledWith(
        7,
        expect.objectContaining({ threshold: 0.84 }),
      );
    });
  });
});
