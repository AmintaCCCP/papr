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
import { useEffect, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import Lightbox from "./components/Lightbox";
import MutePhrasePopover from "./components/MutePhrasePopover";
import PodcastSelectionBar from "./components/PodcastSelectionBar";
import ReaderTypographyPopover from "./components/ReaderTypographyPopover";
import { registerOverlayEscape } from "./lib/overlay";
import { usePlayer } from "./player";
import { useUi } from "./store";

const h = vi.hoisted(() => ({
  activeOverlay: null as
    | null
    | "outline"
    | "typography"
    | "lightbox"
    | "mute"
    | "podcast-chapters"
    | "podcast-selection"
    | "player-sleep"
    | "player-queue",
  readAloudCalls: 0,
}));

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
    refreshTray: vi.fn(async () => undefined),
    listFeeds: vi.fn(async () => [
      {
        id: 1,
        title: "Engineering Blog",
        url: "https://example.com/feed.xml",
        siteUrl: "https://example.com",
        folderId: null,
        faviconUrl: null,
        unreadCount: 2,
        errorCount: 0,
        lastError: null,
        sourceType: "rss",
        autoTranslate: false,
      },
    ]),
    listFolders: vi.fn(async () => []),
    searchArticlesHybrid: vi.fn(async () => []),
    embeddingGetStatus: vi.fn(async () => ({
      engine: "builtin",
      modelId: "builtin:multilingual-e5-small-q8",
      modelReady: true,
      downloading: false,
      downloadPct: 100,
      indexedCount: 0,
      totalEligible: 0,
      paused: false,
      lastError: null,
    })),
  };
});

function MockOutlineOverlay({ onClose }: { onClose: () => void }) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(true);
  const close = () => {
    setOpen(false);
    onClose();
  };
  return (
    <div>
      <button ref={btnRef} type="button" data-testid="outline-trigger">
        Outline
      </button>
      {open && (
        <OutlineBody
          onClose={() => {
            close();
            btnRef.current?.focus();
          }}
        />
      )}
    </div>
  );
}

function OutlineBody({ onClose }: { onClose: () => void }) {
  useEffect(() => registerOverlayEscape(onClose), [onClose]);
  return (
    <nav className="reader-outline" data-papr-overlay="popover">
      Outline
    </nav>
  );
}

function MockPodcastChaptersOverlay({ onClose }: { onClose: () => void }) {
  useEffect(() => registerOverlayEscape(onClose), [onClose]);
  return (
    <div
      className="podcast-chapters-popover"
      role="menu"
      data-papr-overlay="popover"
    >
      Chapters
    </div>
  );
}

function MockPodcastSelectionHost() {
  const containerRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const host = containerRef.current;
    const textEl = textRef.current;
    if (!host || !textEl) return;
    const range = document.createRange();
    range.selectNodeContents(textEl);
    range.getBoundingClientRect = () =>
      ({
        top: 80,
        left: 100,
        right: 220,
        bottom: 100,
        width: 120,
        height: 20,
        x: 100,
        y: 80,
        toJSON: () => ({}),
      }) as DOMRect;
    const sel = {
      isCollapsed: false,
      rangeCount: 1,
      toString: () => "Selected podcast quote",
      getRangeAt: () => range,
      removeAllRanges: vi.fn(),
    } as unknown as Selection;
    const spy = vi.spyOn(window, "getSelection").mockReturnValue(sel);
    host.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    return () => {
      spy.mockRestore();
    };
  }, []);

  return (
    <div ref={containerRef} data-testid="podcast-selection-host">
      <p data-cue-start="12">
        <span ref={textRef}>Selected podcast quote</span>
      </p>
      <PodcastSelectionBar
        containerRef={containerRef}
        articleId={10}
        articleTitle="Podcast Episode"
        audioTrack={null}
      />
    </div>
  );
}

function MockPlayerBarHost({
  ActualPlayerBar,
}: {
  ActualPlayerBar: React.ComponentType;
}) {
  const mode =
    h.activeOverlay === "player-sleep" || h.activeOverlay === "player-queue"
      ? h.activeOverlay
      : null;

  useEffect(() => {
    if (!mode) return;
    const buttonName = mode === "player-sleep" ? /sleep timer/i : /up next/i;
    const btn = screen.queryByRole("button", { name: buttonName });
    if (btn) {
      const timer = window.setTimeout(() => {
        btn.click();
      }, 0);
      return () => window.clearTimeout(timer);
    }
  }, [mode]);

  if (!mode) return null;
  return <ActualPlayerBar />;
}

function MockReaderHost() {
  const [overlay, setOverlay] = useState(h.activeOverlay);
  const typoAnchorRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const onReadAloud = () => {
      h.readAloudCalls += 1;
    };
    window.addEventListener("papr:reader-read-aloud", onReadAloud);
    return () =>
      window.removeEventListener("papr:reader-read-aloud", onReadAloud);
  }, []);
  return (
    <main data-testid="mock-reader">
      <button ref={typoAnchorRef} type="button" data-testid="typo-trigger">
        Aa
      </button>
      {overlay === "outline" && (
        <MockOutlineOverlay onClose={() => setOverlay(null)} />
      )}
      {overlay === "typography" && (
        <ReaderTypographyPopover
          anchorRef={typoAnchorRef}
          onClose={() => setOverlay(null)}
        />
      )}
      {overlay === "lightbox" && (
        <Lightbox
          items={[
            { src: "https://example.com/1.png", alt: "First image" },
            { src: "https://example.com/2.png", alt: "Second image" },
          ]}
          index={0}
          onClose={() => setOverlay(null)}
        />
      )}
      {overlay === "mute" && (
        <MutePhrasePopover
          phrase="crypto"
          x={100}
          y={100}
          feedId={1}
          feedTitle="Engineering Blog"
          onClose={() => setOverlay(null)}
          onMuted={() => {}}
        />
      )}
      {overlay === "podcast-chapters" && (
        <MockPodcastChaptersOverlay onClose={() => setOverlay(null)} />
      )}
      {overlay === "podcast-selection" && <MockPodcastSelectionHost />}
    </main>
  );
}

vi.mock("./components/Sidebar", () => ({
  default: () => <aside data-testid="mock-sidebar" />,
}));
vi.mock("./components/ArticleList", () => ({
  default: () => <section data-testid="mock-article-list" />,
}));
vi.mock("./components/Reader", () => ({
  default: MockReaderHost,
}));
vi.mock("./components/PlayerBar", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./components/PlayerBar")>();
  return {
    __esModule: true,
    default: () => {
      if (
        h.activeOverlay === "player-sleep" ||
        h.activeOverlay === "player-queue"
      ) {
        return <MockPlayerBarHost ActualPlayerBar={actual.default} />;
      }
      return null;
    },
  };
});
vi.mock("./components/BudgetGuardBanner", () => ({
  default: () => null,
}));
vi.mock("./components/SettingsDialog", () => ({
  default: ({ onClose }: { onClose: () => void }) => (
    <div
      className="settings-backdrop"
      data-papr-overlay="modal"
      data-papr-overlay-id="settings"
      data-testid="mock-settings"
    >
      <input data-testid="settings-input" />
      <button type="button" onClick={onClose}>
        Close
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

describe("App overlay guards and Escape isolation", () => {
  beforeEach(() => {
    localStorage.clear();
    h.activeOverlay = null;
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    usePlayer.setState({
      track: {
        kind: "audio",
        articleId: 10,
        title: "Podcast Episode",
        feedTitle: "Engineering Pod",
        src: "https://example.com/ep.mp3",
        durationSecs: 1800,
      },
      playing: false,
      currentTime: 0,
      duration: 1800,
      queue: [],
      sleepTimer: null,
    });
    useUi.setState({
      selectedArticleId: 10,
      focusMode: true,
      aiOpen: true,
      unreadOnly: false,
      briefingOpen: false,
      highlightsOpen: false,
      topicModalCount: 0,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it.each([
    ["outline", ".reader-outline"],
    ["typography", ".reader-typo-pop"],
    ["lightbox", ".lightbox"],
    ["podcast-chapters", ".podcast-chapters-popover"],
    ["podcast-selection", ".podcast-selection-bar"],
    ["player-sleep", ".player-sleep-popover"],
    ["player-queue", ".player-queue-popover"],
  ] as const)(
    "pressing Escape inside %s closes only that overlay and preserves Focus Mode and AI Summary",
    async (kind, selector) => {
      h.activeOverlay = kind;
      const { container } = renderApp();

      await waitFor(() => {
        expect(container.querySelector(selector)).toBeTruthy();
      });

      fireEvent.keyDown(window, { key: "Escape" });

      await waitFor(() => {
        expect(container.querySelector(selector)).toBeNull();
      });
      expect(useUi.getState().focusMode).toBe(true);
      expect(useUi.getState().aiOpen).toBe(true);
    },
  );

  it.each([
    ["player-sleep", ".player-sleep-popover"],
    ["player-queue", ".player-queue-popover"],
  ] as const)(
    "pressing Escape inside %s while Briefing is open closes only the popover and preserves Briefing",
    async (kind, selector) => {
      h.activeOverlay = kind;
      const { container } = renderApp();

      act(() => {
        useUi.getState().setBriefingOpen(true);
      });

      await waitFor(() => {
        expect(useUi.getState().briefingOpen).toBe(true);
        expect(container.querySelector(selector)).toBeTruthy();
      });

      fireEvent.keyDown(window, { key: "Escape" });

      await waitFor(() => {
        expect(container.querySelector(selector)).toBeNull();
      });
      expect(useUi.getState().briefingOpen).toBe(true);
    },
  );

  it.each([
    ["outline", ".reader-outline"],
    ["typography", ".reader-typo-pop"],
    ["mute", ".mute-popover"],
    ["lightbox", ".lightbox"],
    ["podcast-chapters", ".podcast-chapters-popover"],
    ["podcast-selection", ".podcast-selection-bar"],
    ["player-sleep", ".player-sleep-popover"],
    ["player-queue", ".player-queue-popover"],
  ] as const)(
    "blocks single-key shortcuts and Mod+K / Mod+, while %s is open",
    async (kind, selector) => {
      h.activeOverlay = kind;
      const { container } = renderApp();

      await waitFor(() => {
        expect(container.querySelector(selector)).toBeTruthy();
      });

      const initialFocus = useUi.getState().focusMode;
      const initialUnreadOnly = useUi.getState().unreadOnly;

      for (const key of ["j", "k", "s", "b", "u", "f", "v", "a", "?"]) {
        fireEvent.keyDown(window, { key });
      }
      fireEvent.keyDown(window, { key: "k", ctrlKey: true });
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });

      expect(useUi.getState().focusMode).toBe(initialFocus);
      expect(useUi.getState().unreadOnly).toBe(initialUnreadOnly);
      expect(container.querySelector(".cp-backdrop")).toBeNull();
      expect(screen.queryByTestId("mock-settings")).toBeNull();
      expect(container.querySelector(".shortcuts-backdrop")).toBeNull();
    },
  );

  it("preserves Mod+K and Mod+, toggle-close behavior when focus is inside an input", async () => {
    h.activeOverlay = null;
    const { container } = renderApp();

    await waitFor(() => {
      expect(screen.getByTestId("mock-reader")).toBeTruthy();
    });

    // Open Command Palette with Mod+K
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const cpInput = await screen.findByRole("combobox");
    cpInput.focus();

    // Mod+, must NOT stack Settings on top of Command Palette
    fireEvent.keyDown(cpInput, { key: ",", ctrlKey: true });
    expect(screen.queryByTestId("mock-settings")).toBeNull();

    // Mod+K closes Command Palette even while focus is inside its input
    fireEvent.keyDown(cpInput, { key: "k", ctrlKey: true });
    await waitFor(() => {
      expect(container.querySelector(".cp-backdrop")).toBeNull();
    });

    // Open Settings with Mod+,
    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    const settingsInput = await screen.findByTestId("settings-input");
    settingsInput.focus();

    // Mod+K must NOT stack Command Palette on top of Settings
    fireEvent.keyDown(settingsInput, { key: "k", ctrlKey: true });
    expect(container.querySelector(".cp-backdrop")).toBeNull();

    // Mod+, closes Settings even while focus is inside its input
    await act(async () => {
      fireEvent.keyDown(settingsInput, { key: ",", ctrlKey: true });
    });
    await waitFor(() => {
      expect(screen.queryByTestId("mock-settings")).toBeNull();
    });
  });

  it("keeps reader palette commands usable from the briefing view and runs them after Reader remounts", async () => {
    h.readAloudCalls = 0;
    const { container } = renderApp();

    await waitFor(() => {
      expect(screen.getByTestId("mock-reader")).toBeTruthy();
    });

    // App's startup `select` resets the selection/transient view flags, so set
    // up the briefing after mount. It replaces Reader: no listener exists now.
    act(() => {
      useUi.setState({ selectedArticleId: 10 });
      useUi.getState().setBriefingOpen(true);
    });
    await waitFor(() => {
      expect(container.querySelector('[data-testid="mock-reader"]')).toBeNull();
    });

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const item = await screen.findByText("Read article aloud");
    fireEvent.click(item);

    // handleCommand closes the briefing; Reader remounts and its listener
    // receives the dispatched event on the next tick.
    await waitFor(() => {
      expect(useUi.getState().briefingOpen).toBe(false);
      expect(screen.getByTestId("mock-reader")).toBeTruthy();
      expect(h.readAloudCalls).toBe(1);
    });
  });
});
