// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { useUi } from "../store";
import { useToasts } from "../toast";
import SettingsDialog from "./SettingsDialog";

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(async () => "0.19.0"),
}));
vi.mock("@tauri-apps/plugin-autostart", () => ({
  isEnabled: vi.fn(async () => false),
  enable: vi.fn(async () => {}),
  disable: vi.fn(async () => {}),
}));
vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listFeeds: vi.fn(async () => []),
    listRules: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    getSetting: vi.fn(async () => null),
    setSetting: vi.fn(async () => undefined),
    refreshTray: vi.fn(async () => undefined),
  };
});

function renderPodcastSettings() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <SettingsDialog
        initialSection="podcast"
        onClose={() => {}}
        onToast={() => {}}
        onAddFeed={() => {}}
        onOpenMarketplace={() => {}}
      />
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  localStorage.clear();
  await i18n.changeLanguage("en");
  useToasts.getState().clear();
  useUi.getState().setPref({
    podcastSubtitleMode: "original",
    podcastAutoTranslate: false,
    podcastAutoFollow: true,
    podcastShowInlineTimestamps: true,
    podcastAutoPlayNext: true,
    podcastDefaultTab: "transcript",
    podcastStudyTabsEnabled: true,
  });
});

afterEach(() => {
  cleanup();
});

describe("Podcast Settings", () => {
  it("exposes expected defaults and persists updates via SettingsDialog", () => {
    const initial = useUi.getState().prefs;
    expect(initial.podcastSubtitleMode).toBe("original");
    expect(initial.podcastAutoTranslate).toBe(false);
    expect(initial.podcastAutoFollow).toBe(true);
    expect(initial.podcastShowInlineTimestamps).toBe(true);
    expect(initial.podcastAutoPlayNext).toBe(true);
    expect(initial.podcastDefaultTab).toBe("transcript");
    expect(initial.podcastStudyTabsEnabled).toBe(true);

    renderPodcastSettings();

    expect(screen.getByText("Subtitles & Transcript")).toBeTruthy();
    expect(screen.getByText("Guided Reading & Deep Read")).toBeTruthy();
    expect(screen.getByText("Playback")).toBeTruthy();

    // Toggle Auto-translate podcast transcripts ON
    const switches = screen.getAllByRole("checkbox");
    expect(switches).toHaveLength(5);
    fireEvent.click(switches[0]); // podcastAutoTranslate
    expect(useUi.getState().prefs.podcastAutoTranslate).toBe(true);
    expect(localStorage.getItem("pref.podcastAutoTranslate")).toBe("1");

    // Toggle Auto-follow OFF
    fireEvent.click(switches[1]); // podcastAutoFollow
    expect(useUi.getState().prefs.podcastAutoFollow).toBe(false);
    expect(localStorage.getItem("pref.podcastAutoFollow")).toBe("0");

    // Change default subtitle display mode to Bilingual
    const selects = screen.getAllByRole("combobox");
    expect(selects).toHaveLength(2);
    fireEvent.change(selects[0], { target: { value: "bilingual" } });
    expect(useUi.getState().prefs.podcastSubtitleMode).toBe("bilingual");
    expect(localStorage.getItem("pref.podcastSubtitleMode")).toBe("bilingual");

    // Change default podcast reading tab to Guide
    fireEvent.change(selects[1], { target: { value: "guide" } });
    expect(useUi.getState().prefs.podcastDefaultTab).toBe("guide");
    expect(localStorage.getItem("pref.podcastDefaultTab")).toBe("guide");
  });
});
