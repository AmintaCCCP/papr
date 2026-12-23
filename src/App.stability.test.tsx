// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { usePlayer } from "./player";
import { useUi } from "./store";

const h = vi.hoisted(() => {
  return {
    readerShouldCrash: false,
    listShouldCrash: false,
    playerBarShouldCrash: false,
  };
});

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    setBackgroundColor: vi.fn(async () => undefined),
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setBackgroundColor: vi.fn(async () => undefined),
  }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => undefined),
}));
vi.mock("./lib/updater", () => ({
  checkForUpdates: vi.fn(async () => {}),
}));
vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    setSetting: vi.fn(async () => undefined),
    getSetting: vi.fn(async () => null),
    listFeeds: vi.fn(async () => []),
    listFolders: vi.fn(async () => []),
  };
});

vi.mock("./components/Sidebar", () => ({
  default: ({ onOpenSettings }: { onOpenSettings: () => void }) => (
    <aside data-testid="mock-sidebar">
      <button type="button" onClick={onOpenSettings}>
        Open Settings
      </button>
    </aside>
  ),
}));

vi.mock("./components/ArticleList", () => ({
  default: () => {
    if (h.listShouldCrash) throw new Error("ArticleList synthetic crash");
    return <section data-testid="mock-article-list">Article List OK</section>;
  },
}));

vi.mock("./components/Reader", () => ({
  default: () => {
    if (h.readerShouldCrash) throw new Error("Reader synthetic crash");
    return <main data-testid="mock-reader">Reader OK</main>;
  },
}));

vi.mock("./components/PlayerBar", () => ({
  default: () => {
    if (h.playerBarShouldCrash) throw new Error("PlayerBar synthetic crash");
    const track = usePlayer((s) => s.track);
    if (!track) return null;
    return <div data-testid="mock-player-bar">PlayerBar OK</div>;
  },
}));

vi.mock("./components/BudgetGuardBanner", () => ({
  default: () => null,
}));

vi.mock("./components/SettingsDialog", () => ({
  default: ({
    onOpenMarketplace,
    onClose,
  }: {
    onOpenMarketplace: () => void;
    onClose: () => void;
  }) => (
    <div data-testid="mock-settings-dialog">
      <button type="button" onClick={onOpenMarketplace}>
        RSSHub Marketplace
      </button>
      <button type="button" onClick={onClose}>
        Close Settings
      </button>
    </div>
  ),
}));

vi.mock("./components/AddFeedDialog", () => ({
  default: ({
    onClose,
    initialTab,
  }: {
    onClose: () => void;
    initialTab?: string;
  }) => (
    <div data-testid="mock-add-source" data-initial-tab={initialTab ?? ""}>
      <button type="button" onClick={onClose}>
        Close Marketplace
      </button>
    </div>
  ),
}));

function renderApp() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <App />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  h.readerShouldCrash = false;
  h.listShouldCrash = false;
  h.playerBarShouldCrash = false;
  usePlayer.getState().close();
  useUi.setState({
    selectedArticleId: 1,
    modalOpen: false,
    briefingOpen: false,
    aiChatOpen: false,
    focusMode: false,
  });
});

afterEach(() => {
  cleanup();
  usePlayer.getState().close();
  vi.restoreAllMocks();
});

describe("App modalOpen guard and pane-level ErrorBoundary isolation", () => {
  it("keeps modalOpen true while AddFeedDialog (RSSHub tab) is open and resets it on close", async () => {
    renderApp();
    expect(useUi.getState().modalOpen).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    await waitFor(() => {
      expect(screen.getByTestId("mock-settings-dialog")).toBeTruthy();
      expect(useUi.getState().modalOpen).toBe(true);
    });

    fireEvent.click(screen.getByRole("button", { name: "RSSHub Marketplace" }));
    await waitFor(() => {
      const dialog = screen.getByTestId("mock-add-source");
      expect(dialog).toBeTruthy();
      expect(dialog.getAttribute("data-initial-tab")).toBe("rsshub");
      expect(useUi.getState().modalOpen).toBe(true);
    });

    fireEvent.click(screen.getByRole("button", { name: "Close Marketplace" }));
    await waitFor(() => {
      expect(screen.queryByTestId("mock-add-source")).toBeNull();
      expect(useUi.getState().modalOpen).toBe(false);
    });
  });

  it("contains a Reader render crash inside the Reader pane and recovers via article switch without tearing down sibling panes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    h.readerShouldCrash = true;

    const { container } = renderApp();

    // Sidebar and ArticleList stay mounted and interactive while Reader shows its local fallback.
    expect(screen.getByTestId("mock-sidebar")).toBeTruthy();
    expect(screen.getByTestId("mock-article-list")).toBeTruthy();
    expect(container.querySelector('.pane-error[role="alert"]')).toBeTruthy();
    expect(screen.queryByTestId("mock-reader")).toBeNull();

    // Switching to another article resets Reader's ErrorBoundary automatically.
    h.readerShouldCrash = false;
    act(() => {
      useUi.setState({ selectedArticleId: 2 });
    });

    await waitFor(() => {
      expect(screen.getByTestId("mock-reader")).toBeTruthy();
      expect(container.querySelector('.pane-error[role="alert"]')).toBeNull();
    });
  });

  it("contains a PlayerBar render crash in a compact pane fallback with Retry and Close while keeping reading panes interactive", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    usePlayer.getState().play({
      kind: "tts",
      articleId: 1,
      title: "Track One",
      feedTitle: "Feed",
      sentences: ["Hello."],
      bodyVersion: "v1",
    });
    h.playerBarShouldCrash = true;

    const { container } = renderApp();

    // Sibling panes remain mounted and usable.
    expect(screen.getByTestId("mock-sidebar")).toBeTruthy();
    expect(screen.getByTestId("mock-article-list")).toBeTruthy();
    expect(screen.getByTestId("mock-reader")).toBeTruthy();

    await waitFor(() => {
      const alert = container.querySelector(
        '.pane-error.pane-error--player[role="alert"]',
      );
      expect(alert).toBeTruthy();
    });
    expect(screen.queryByTestId("mock-player-bar")).toBeNull();

    // Retry recovers PlayerBar when the failure clears.
    h.playerBarShouldCrash = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(screen.getByTestId("mock-player-bar")).toBeTruthy();
      expect(
        container.querySelector('.pane-error--player[role="alert"]'),
      ).toBeNull();
    });

    // Crash again -> Close dismisses the fallback and closes the player store.
    h.playerBarShouldCrash = true;
    act(() => {
      usePlayer.getState().play({
        kind: "tts",
        articleId: 2,
        title: "Track Two",
        feedTitle: "Feed",
        sentences: ["World."],
        bodyVersion: "v2",
      });
    });
    await waitFor(() => {
      expect(
        container.querySelector('.pane-error--player[role="alert"]'),
      ).toBeTruthy();
    });

    h.playerBarShouldCrash = false;
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(usePlayer.getState().track).toBeNull();
      expect(
        container.querySelector('.pane-error--player[role="alert"]'),
      ).toBeNull();
    });
  });
});
