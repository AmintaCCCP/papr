// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasActiveOverlay } from "../lib/overlay";
import { getTopicFeedExportCopy } from "../lib/topicFeedExportI18n";

const h = vi.hoisted(() => ({
  webServerStatus: vi.fn(),
  webServerStart: vi.fn(),
  lang: "en",
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    webServerStatus: h.webServerStatus,
    webServerStart: h.webServerStart,
  };
});

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string) => k,
    i18n: { language: h.lang },
  }),
}));

import TopicFeedExportPopover from "./TopicFeedExportPopover";

describe("TopicFeedExportPopover", () => {
  const writeText = vi.fn();

  beforeEach(() => {
    h.lang = "en";
    h.webServerStatus.mockReset();
    h.webServerStart.mockReset();
    writeText.mockReset();
    writeText.mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("shows stopped guidance, starts the local server inline, and switches to copyable RSS & JSON Feed URLs", async () => {
    h.webServerStatus.mockResolvedValue({
      running: false,
      port: 14320,
      token: null,
      url: null,
      urls: [],
      pairCodeExpiresInSecs: null,
    });
    h.webServerStart.mockResolvedValue({
      running: true,
      port: 14320,
      token: "tok_abc123456789",
      url: "http://192.168.1.42:14320/?pair=TEMP",
      urls: ["http://192.168.1.42:14320/?pair=TEMP"],
      pairCodeExpiresInSecs: 600,
    });

    const copy = getTopicFeedExportCopy("en");
    render(<TopicFeedExportPopover topicId={7} topicName="AI Agents" />);

    expect(hasActiveOverlay()).toBe(false);
    const trigger = screen.getByRole("button", { name: copy.triggerLabel });
    fireEvent.click(trigger);

    const dialog = await screen.findByRole("dialog", {
      name: copy.popoverTitle,
    });
    expect(dialog.getAttribute("data-papr-overlay")).toBe("popover");
    expect(hasActiveOverlay()).toBe(true);

    const startBtn = await screen.findByRole("button", {
      name: copy.startServer,
    });
    fireEvent.click(startBtn);

    await waitFor(() => expect(h.webServerStart).toHaveBeenCalledTimes(1));

    const rssInput = (await screen.findByLabelText(
      copy.rssUrlAria,
    )) as HTMLInputElement;
    const jsonInput = screen.getByLabelText(
      copy.jsonUrlAria,
    ) as HTMLInputElement;

    expect(rssInput.value).toBe(
      "http://127.0.0.1:14320/feeds/topic/7.xml?token=tok_abc123456789",
    );
    expect(jsonInput.value).toBe(
      "http://127.0.0.1:14320/feeds/topic/7.json?token=tok_abc123456789",
    );
  });

  it("toggles access token, switches between localhost and LAN host, and copies with feedback", async () => {
    h.webServerStatus.mockResolvedValue({
      running: true,
      port: 14320,
      token: "secret-tok-99999",
      url: "http://192.168.1.88:14320/",
      urls: ["http://192.168.1.88:14320/"],
      pairCodeExpiresInSecs: null,
    });

    const copy = getTopicFeedExportCopy("en");
    render(<TopicFeedExportPopover topicId={12} topicName="LLM Infra" />);

    fireEvent.click(screen.getByRole("button", { name: copy.triggerLabel }));

    const rssInput = (await screen.findByLabelText(
      copy.rssUrlAria,
    )) as HTMLInputElement;
    const jsonInput = screen.getByLabelText(
      copy.jsonUrlAria,
    ) as HTMLInputElement;

    // Switch to LAN host
    const lanBtn = screen.getByRole("button", {
      name: /LAN \(192\.168\.1\.88\)/,
    });
    fireEvent.click(lanBtn);
    expect(rssInput.value).toBe(
      "http://192.168.1.88:14320/feeds/topic/12.xml?token=secret-tok-99999",
    );
    expect(jsonInput.value).toBe(
      "http://192.168.1.88:14320/feeds/topic/12.json?token=secret-tok-99999",
    );

    // Toggle off access token
    const tokenSwitch = screen.getByRole("switch", {
      name: copy.includeTokenLabel,
    });
    expect(tokenSwitch.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(tokenSwitch);
    expect(tokenSwitch.getAttribute("aria-checked")).toBe("false");
    expect(rssInput.value).toBe("http://192.168.1.88:14320/feeds/topic/12.xml");
    expect(jsonInput.value).toBe(
      "http://192.168.1.88:14320/feeds/topic/12.json",
    );

    // Copy RSS URL and verify feedback
    const copyButtons = screen.getAllByRole("button", { name: copy.copy });
    fireEvent.click(copyButtons[0]);
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "http://192.168.1.88:14320/feeds/topic/12.xml",
      ),
    );
    expect(screen.getByText(copy.copied)).toBeTruthy();
  });

  it("closes on Escape key (restoring trigger focus) and on outside mousedown", async () => {
    h.webServerStatus.mockResolvedValue({
      running: true,
      port: 14320,
      token: "tok_123456789012",
      url: "http://127.0.0.1:14320/",
      urls: ["http://127.0.0.1:14320/"],
      pairCodeExpiresInSecs: null,
    });

    const copy = getTopicFeedExportCopy("en");
    render(
      <div>
        <button type="button">Outside target</button>
        <TopicFeedExportPopover topicId={3} topicName="Rust" />
      </div>,
    );

    const trigger = screen.getByRole("button", { name: copy.triggerLabel });
    fireEvent.click(trigger);
    await screen.findByRole("dialog", { name: copy.popoverTitle });

    // Escape closes popover and prevents global shortcut leakage
    const esc = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: copy.popoverTitle }),
      ).toBeNull(),
    );
    expect(document.activeElement).toBe(trigger);
    expect(hasActiveOverlay()).toBe(false);

    // Reopen and close via outside mousedown
    fireEvent.click(trigger);
    await screen.findByRole("dialog", { name: copy.popoverTitle });
    fireEvent.mouseDown(screen.getByRole("button", { name: "Outside target" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: copy.popoverTitle }),
      ).toBeNull(),
    );
  });

  it("resolves trilingual zh/en/ja copy", () => {
    expect(getTopicFeedExportCopy("zh-CN").triggerLabel).toBe("订阅输出");
    expect(getTopicFeedExportCopy("en-US").triggerLabel).toBe("Feed export");
    expect(getTopicFeedExportCopy("ja-JP").triggerLabel).toBe("フィード出力");
  });
});
