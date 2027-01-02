// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { useUi } from "../store";
import { flushVirtualizerTimers } from "../test/virtualizerTeardown";
import ArticleList from "./ArticleList";

const h = vi.hoisted(() => ({
  getSetting: vi.fn<(key: string) => Promise<string | null>>(async () => null),
  listFeeds: vi.fn(async () => []),
  listArticles: vi.fn(async () => []),
  articleIndex: vi.fn(async () => null),
  markAllRead: vi.fn(async () => [] as number[]),
  setSetting: vi.fn(async () => {}),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getSetting: h.getSetting,
    listFeeds: h.listFeeds,
    listArticles: h.listArticles,
    articleIndex: h.articleIndex,
    markAllRead: h.markAllRead,
    setSetting: h.setSetting,
  };
});

beforeEach(async () => {
  await i18n.changeLanguage("en");
  h.getSetting.mockReset().mockResolvedValue(null);
  h.setSetting.mockReset().mockResolvedValue(undefined);
  useUi.setState({
    query: { kind: "all" },
    queryLabel: "All",
    unreadOnly: false,
    sortOldest: false,
    listAnchor: 0,
    selectedArticleId: null,
    viewMode: "list",
    density: "cozy",
    readerBackStack: [],
  });
});

afterEach(async () => {
  cleanup();
  await flushVirtualizerTimers();
});

const renderToolbar = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ArticleList onToast={() => {}} />
    </QueryClientProvider>,
  );
};

const openListMoreMenu = (container: HTMLElement) => {
  const moreBtn = container.querySelector<HTMLButtonElement>(
    '[data-testid="list-more-menu-btn"]',
  )!;
  if (moreBtn.getAttribute("aria-expanded") !== "true") {
    fireEvent.click(moreBtn);
  }
  return document.querySelector<HTMLElement>(".list-more-menu")!;
};

describe("ArticleList toolbar controls", () => {
  it("keeps AI dedup in the 48px header and exposes auto-translate, hide summary, and triage criteria inside the more menu", async () => {
    const { container } = renderToolbar();

    const dedupBtn =
      container.querySelector<HTMLButtonElement>(".list-action-btn");
    expect(dedupBtn).toBeTruthy();
    expect(dedupBtn!.closest(".s-seg")).toBeNull();
    const header = container.querySelector(".list-header");
    expect(header).toBeTruthy();
    expect(dedupBtn!.closest(".list-header")).toBe(header);

    const menu = openListMoreMenu(container);
    const toggle = await waitFor(
      () => menu.querySelector<HTMLButtonElement>(".list-toggle-btn")!,
    );
    expect(toggle).toBeTruthy();
    expect(toggle.closest(".s-seg")).toBeNull();
    expect(menu.textContent).toContain(i18n.t("articleList.hideSummary"));
    expect(menu.textContent).toContain(i18n.t("triage.criteria.openBtn"));
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.getAttribute("title")).toBe(
      i18n.t("articleList.translateToggleOff"),
    );
    // The toggle stays disabled until the stored mode has been read.
    await waitFor(() => expect(toggle.disabled).toBe(false));

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith("list_translate_mode", "auto");
    });
    await waitFor(() => {
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      expect(toggle.classList.contains("on")).toBe(true);
      expect(toggle.getAttribute("title")).toBe(
        i18n.t("articleList.translateToggleOn"),
      );
    });

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith("list_translate_mode", "off");
      expect(toggle.getAttribute("aria-checked")).toBe("false");
    });
  });

  it("hides the AI dedup action button in starred view while keeping the translate toggle", async () => {
    act(() => useUi.setState({ query: { kind: "starred" } }));
    const { container } = renderToolbar();

    expect(container.querySelector(".list-action-btn")).toBeNull();
    openListMoreMenu(container);
    await waitFor(() => {
      expect(document.querySelector(".list-toggle-btn")).toBeTruthy();
    });
  });

  it("ignores rapid double-clicks while saving and re-enables on error for retry", async () => {
    let rejectFirst!: (err: Error) => void;
    h.setSetting.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );

    const { container } = renderToolbar();
    openListMoreMenu(container);
    const toggle = await waitFor(
      () => document.querySelector<HTMLButtonElement>(".list-toggle-btn")!,
    );
    await waitFor(() => expect(toggle.disabled).toBe(false));

    fireEvent.click(toggle);
    expect(toggle.disabled).toBe(true);
    fireEvent.click(toggle);
    expect(h.setSetting).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectFirst(new Error("save failed"));
      await Promise.resolve();
    });

    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledTimes(2);
      expect(toggle.getAttribute("aria-checked")).toBe("true");
    });
  });

  it("disables the translate toggle while list_translate_mode is still loading", async () => {
    let resolveMode!: (val: string | null) => void;
    h.getSetting.mockImplementation((key?: string) =>
      key === "list_translate_mode"
        ? new Promise<string | null>((resolve) => {
            resolveMode = resolve;
          })
        : Promise.resolve(null),
    );

    const { container } = renderToolbar();
    openListMoreMenu(container);
    const toggle = await waitFor(
      () => document.querySelector<HTMLButtonElement>(".list-toggle-btn")!,
    );
    expect(toggle.disabled).toBe(true);
    fireEvent.click(toggle);
    expect(h.setSetting).not.toHaveBeenCalled();

    await act(async () => {
      resolveMode("auto");
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
      expect(toggle.getAttribute("aria-checked")).toBe("true");
    });
  });

  it("allows saving Original directly when loading list_translate_mode fails", async () => {
    h.getSetting.mockImplementation((key?: string) =>
      key === "list_translate_mode"
        ? Promise.reject(new Error("read failed"))
        : Promise.resolve(null),
    );

    const { container, getByRole } = renderToolbar();
    openListMoreMenu(container);
    const group = await waitFor(() =>
      getByRole("group", { name: i18n.t("articleList.translateMode") }),
    );
    expect(document.querySelector(".list-toggle-btn")).toBeNull();

    const originalBtn = group.querySelectorAll("button")[0];
    const autoBtn = group.querySelectorAll("button")[1];
    expect(originalBtn.textContent).toBe(
      i18n.t("articleList.translateOffShort"),
    );
    expect(autoBtn.textContent).toBe(i18n.t("articleList.translateAutoShort"));

    fireEvent.click(originalBtn);
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith("list_translate_mode", "off");
    });
    expect(h.setSetting).toHaveBeenCalledTimes(1);

    const toggle = await waitFor(
      () => document.querySelector<HTMLButtonElement>(".list-toggle-btn")!,
    );
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("renders .list-more-menu as a non-modal dialog with switch/radiogroup semantics and restores focus on Escape", async () => {
    const { container } = renderToolbar();
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="list-more-menu-btn"]',
    )!;
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    trigger.focus();
    fireEvent.click(trigger);

    const dialog = document.querySelector<HTMLElement>(".list-more-menu")!;
    expect(dialog).toBeTruthy();
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("false");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(trigger.getAttribute("aria-controls")).toBe(dialog.id);
    expect(
      dialog.querySelector(
        '[role="menu"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]',
      ),
    ).toBeNull();
    const radioGroup = dialog.querySelector<HTMLElement>(
      '[role="radiogroup"]',
    )!;
    expect(radioGroup).toBeTruthy();
    const radios = Array.from(
      radioGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    );
    const lastIdx = radios.length - 1;
    expect(radios.length).toBeGreaterThanOrEqual(4);
    expect(radios[0].getAttribute("aria-checked")).toBe("true");
    expect(radios[0].getAttribute("tabindex")).toBe("0");
    expect(
      radios.slice(1).every((r) => r.getAttribute("tabindex") === "-1"),
    ).toBe(true);

    // ArrowDown / ArrowUp / End / Home move selection, roving tabindex, and focus.
    radios[0].focus();
    fireEvent.keyDown(radioGroup, { key: "ArrowDown" });
    expect(radios[1].getAttribute("aria-checked")).toBe("true");
    expect(radios[1].getAttribute("tabindex")).toBe("0");
    expect(radios[0].getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(radios[1]);

    fireEvent.keyDown(radioGroup, { key: "End" });
    expect(radios[lastIdx].getAttribute("aria-checked")).toBe("true");
    expect(radios[lastIdx].getAttribute("tabindex")).toBe("0");
    expect(document.activeElement).toBe(radios[lastIdx]);

    fireEvent.keyDown(radioGroup, { key: "ArrowRight" });
    expect(radios[0].getAttribute("aria-checked")).toBe("true");
    expect(radios[0].getAttribute("tabindex")).toBe("0");
    expect(document.activeElement).toBe(radios[0]);

    fireEvent.keyDown(radioGroup, { key: "ArrowUp" });
    expect(radios[lastIdx].getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios[lastIdx]);

    fireEvent.keyDown(radioGroup, { key: "Home" });
    expect(radios[0].getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios[0]);

    expect(dialog.querySelectorAll('[role="switch"]').length).toBeGreaterThan(
      0,
    );
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Escape closes the dialog and restores focus to trigger.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(document.querySelector(".list-more-menu")).toBeNull();
    });
    expect(document.activeElement).toBe(trigger);
  });
});
