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
import { useToasts } from "../toast";
import SettingsDialog from "./SettingsDialog";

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

const h = vi.hoisted(() => ({
  getSetting: vi.fn(async (_key: string): Promise<string | null> => null),
  setSetting: vi.fn(async (_key: string, _val: string) => {}),
  applyNetworkSettings: vi.fn(async () => {}),
  storageStats: vi.fn(async () => ({
    dbBytes: 1024,
    articleCount: 10,
    feedCount: 2,
  })),
  listFeeds: vi.fn(async () => []),
  engineStatus: vi.fn(async () => ({ installed: false, info: null })),
  rsshubRoutesInstalled: vi.fn(async () => []),
  importOpml: vi.fn(async () => 4),
  exportOpml: vi.fn(async () => "<opml/>"),
  saveTextFile: vi.fn(async () => true),
}));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(async () => "0.19.0"),
}));
vi.mock("@tauri-apps/plugin-autostart", () => ({
  isEnabled: vi.fn(async () => false),
  enable: vi.fn(async () => {}),
  disable: vi.fn(async () => {}),
}));
vi.mock("../lib/save", () => ({
  saveTextFile: h.saveTextFile,
}));
vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getSetting: h.getSetting,
    setSetting: h.setSetting,
    applyNetworkSettings: h.applyNetworkSettings,
    storageStats: h.storageStats,
    listFeeds: h.listFeeds,
    engineStatus: h.engineStatus,
    rsshubRoutesInstalled: h.rsshubRoutesInstalled,
    importOpml: h.importOpml,
    exportOpml: h.exportOpml,
  };
});

function renderSettings(initialSection: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <SettingsDialog
        initialSection={initialSection}
        onClose={() => {}}
        onToast={() => {}}
        onAddFeed={() => {}}
        onOpenMarketplace={() => {}}
      />
    </QueryClientProvider>,
  );
}

describe("SettingsDialog guarded mutations and persisted settings rollback", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    useToasts.setState({ current: null });
    h.getSetting.mockReset().mockResolvedValue(null);
    h.setSetting.mockReset().mockResolvedValue(undefined);
    h.applyNetworkSettings.mockReset().mockResolvedValue(undefined);
    h.storageStats.mockReset().mockResolvedValue({
      dbBytes: 1024,
      articleCount: 10,
      feedCount: 2,
    });
    h.listFeeds.mockReset().mockResolvedValue([]);
    h.engineStatus
      .mockReset()
      .mockResolvedValue({ installed: false, info: null });
    h.rsshubRoutesInstalled.mockReset().mockResolvedValue([]);
    h.importOpml.mockReset().mockResolvedValue(4);
    h.exportOpml.mockReset().mockResolvedValue("<opml/>");
    h.saveTextFile.mockReset().mockResolvedValue(true);
  });

  afterEach(() => {
    cleanup();
    useToasts.setState({ current: null });
  });

  it("rolls back SettingFlag toggle and raises an error toast when setSetting fails", async () => {
    h.setSetting.mockRejectedValueOnce(new Error("disk full"));

    const { container } = renderSettings("notifications");
    const toggle = container.querySelector(
      'input.s-toggle[type="checkbox"]',
    ) as HTMLInputElement;
    expect(toggle.checked).toBe(true); // fallback = true on first flag

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(toggle.checked).toBe(true);
      expect(useToasts.getState().current?.tone).toBe("error");
      expect(useToasts.getState().current?.text).toContain("disk full");
    });
  });

  it("rolls back retention_days, net_concurrency, and net_timeout_sec on persistence failure", async () => {
    const { container } = renderSettings("advanced");

    // 1. retention_days select
    h.setSetting.mockRejectedValueOnce(new Error("retention write failed"));
    const selects = container.querySelectorAll("select.s-select");
    const retentionSelect = selects[0] as HTMLSelectElement;
    expect(retentionSelect.value).toBe("forever");

    fireEvent.change(retentionSelect, { target: { value: "30" } });
    await waitFor(() => {
      expect(retentionSelect.value).toBe("forever");
      expect(useToasts.getState().current?.tone).toBe("error");
      expect(useToasts.getState().current?.text).toContain(
        "retention write failed",
      );
    });

    // 2. net_concurrency slider
    useToasts.setState({ current: null });
    h.setSetting.mockRejectedValueOnce(new Error("concurrency write failed"));
    const sliders = container.querySelectorAll('input.s-slider[type="range"]');
    const concurrencySlider = sliders[0] as HTMLInputElement;
    expect(concurrencySlider.value).toBe("6");

    fireEvent.change(concurrencySlider, { target: { value: "12" } });
    fireEvent.pointerUp(concurrencySlider);
    await waitFor(() => {
      expect(concurrencySlider.value).toBe("6");
      expect(useToasts.getState().current?.tone).toBe("error");
      expect(useToasts.getState().current?.text).toContain(
        "concurrency write failed",
      );
    });

    // 3. net_timeout_sec slider
    useToasts.setState({ current: null });
    h.setSetting.mockRejectedValueOnce(new Error("timeout write failed"));
    const timeoutSlider = sliders[1] as HTMLInputElement;
    expect(timeoutSlider.value).toBe("30");

    fireEvent.change(timeoutSlider, { target: { value: "60" } });
    fireEvent.pointerUp(timeoutSlider);
    await waitFor(() => {
      expect(timeoutSlider.value).toBe("30");
      expect(useToasts.getState().current?.tone).toBe("error");
      expect(useToasts.getState().current?.text).toContain(
        "timeout write failed",
      );
    });
  });

  it("disables OPML Import and Export buttons while async operations are in flight", async () => {
    let resolveExport!: (xml: string) => void;
    h.exportOpml.mockImplementationOnce(
      () =>
        new Promise<string>((res) => {
          resolveExport = res;
        }),
    );

    const { getByRole, container } = renderSettings("subscriptions");
    const importBtn = getByRole("button", {
      name: /Import OPML/,
    }) as HTMLButtonElement;
    const exportBtn = getByRole("button", {
      name: /Export/,
    }) as HTMLButtonElement;

    fireEvent.click(exportBtn);
    await waitFor(() => {
      expect(exportBtn.disabled).toBe(true);
      expect(importBtn.disabled).toBe(true);
      expect(exportBtn.textContent).toContain("Exporting");
    });

    // Repeat click while exporting is ignored
    fireEvent.click(exportBtn);
    expect(h.exportOpml).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveExport("<opml/>");
    });
    await waitFor(() => {
      expect(exportBtn.disabled).toBe(false);
      expect(importBtn.disabled).toBe(false);
    });

    // Now test importOpml pending guard
    let resolveImport!: (n: number) => void;
    h.importOpml.mockImplementationOnce(
      () =>
        new Promise<number>((res) => {
          resolveImport = res;
        }),
    );
    const fileInput = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const file = new File(["<opml/>"], "feeds.opml", { type: "text/xml" });
    Object.defineProperty(file, "text", {
      value: async () => "<opml/>",
    });

    fireEvent.change(fileInput, { target: { files: [file] } });
    await waitFor(() => {
      expect(importBtn.disabled).toBe(true);
      expect(exportBtn.disabled).toBe(true);
      expect(importBtn.textContent).toContain("Importing");
    });

    await act(async () => {
      resolveImport(3);
    });
    await waitFor(() => {
      expect(importBtn.disabled).toBe(false);
      expect(exportBtn.disabled).toBe(false);
    });
  });
});
