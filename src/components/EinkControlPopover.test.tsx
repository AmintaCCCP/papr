// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyEinkToDom, DEFAULT_EINK_STATE, useEinkMode } from "../einkMode";
import en from "../locales/en.json";
import {
  applyReflectiveLcdToDom,
  DEFAULT_REFLECTIVE_LCD_STATE,
  REFLECTIVE_LCD_STORAGE_KEY,
  useReflectiveLcd,
} from "../reflectiveLcd";
import { DisplayModeControls } from "./EinkControlPopover";
import EinkOverlay from "./EinkOverlay";
import ReflectiveLcdOverlay from "./ReflectiveLcdOverlay";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const parts = key.split(".");
      let cur: unknown = en;
      for (const p of parts) {
        cur = (cur as Record<string, unknown> | undefined)?.[p];
      }
      return typeof cur === "string" ? cur : key;
    },
  }),
}));

describe("DisplayModeControls & EinkOverlay", () => {
  beforeEach(() => {
    window.localStorage.clear();
    applyEinkToDom({ ...DEFAULT_EINK_STATE, enabled: false });
    useEinkMode.setState({ ...DEFAULT_EINK_STATE });
    applyReflectiveLcdToDom({
      ...DEFAULT_REFLECTIVE_LCD_STATE,
      enabled: false,
    });
    useReflectiveLcd.setState({ ...DEFAULT_REFLECTIVE_LCD_STATE });
  });

  afterEach(() => {
    cleanup();
  });

  it("toggles E-Ink mode, mounts overlay, switches ambient presets, and adjusts sliders", () => {
    render(
      <>
        <DisplayModeControls />
        <EinkOverlay />
      </>,
    );

    // Overlay is not mounted while E-Ink is off.
    expect(screen.queryByTestId("eink-overlay")).toBeNull();

    // Master switch enables E-Ink mode and renders the non-interactive overlay.
    const masterSwitch = screen.getByRole("switch", {
      name: en.eink.enableLabel,
    });
    expect(masterSwitch.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(masterSwitch);
    expect(masterSwitch.getAttribute("aria-checked")).toBe("true");
    expect(document.documentElement.dataset.eink).toBe("on");
    expect(screen.getByTestId("eink-overlay")).toBeTruthy();

    // Switch ambient preset to Warm Desk Lamp.
    const lampBtn = screen.getByRole("button", { name: en.eink.ambientLamp });
    fireEvent.click(lampBtn);
    expect(lampBtn.getAttribute("aria-pressed")).toBe("true");
    expect(document.documentElement.dataset.einkAmbient).toBe("lamp");

    // Adjust frontlight brightness & warmth sliders.
    const brightnessSlider = screen.getByRole("slider", {
      name: en.eink.frontlightBrightness,
    });
    fireEvent.change(brightnessSlider, { target: { value: "55" } });
    expect(useEinkMode.getState().brightness).toBe(55);
    expect(
      document.documentElement.style.getPropertyValue(
        "--eink-frontlight-brightness",
      ),
    ).toBe("55%");

    const warmthSlider = screen.getByRole("slider", {
      name: en.eink.frontlightWarmth,
    });
    fireEvent.change(warmthSlider, { target: { value: "90" } });
    expect(useEinkMode.getState().warmth).toBe(90);
    expect(
      document.documentElement.style.getPropertyValue(
        "--eink-frontlight-warmth",
      ),
    ).toBe("90%");

    // Toggle matte monochrome images switch.
    const monoSwitch = screen.getByRole("switch", {
      name: en.eink.monoImagesLabel,
    });
    expect(monoSwitch.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(monoSwitch);
    expect(monoSwitch.getAttribute("aria-checked")).toBe("false");
    expect(document.documentElement.dataset.einkMonoImages).toBe("off");

    // Reset restores ambient & sliders while keeping E-Ink enabled.
    fireEvent.click(screen.getByRole("button", { name: en.eink.reset }));
    expect(useEinkMode.getState().enabled).toBe(true);
    expect(useEinkMode.getState().ambient).toBe(DEFAULT_EINK_STATE.ambient);
    expect(useEinkMode.getState().brightness).toBe(
      DEFAULT_EINK_STATE.brightness,
    );
    expect(useEinkMode.getState().warmth).toBe(DEFAULT_EINK_STATE.warmth);
    expect(useEinkMode.getState().monoImages).toBe(
      DEFAULT_EINK_STATE.monoImages,
    );
  });

  it("auto-enables E-Ink mode when selecting an ambient preset while currently off", () => {
    render(<DisplayModeControls />);
    fireEvent.click(
      screen.getByRole("button", { name: en.eink.ambientSunlight }),
    );
    expect(useEinkMode.getState().enabled).toBe(true);
    expect(useEinkMode.getState().ambient).toBe("sunlight");
    expect(document.documentElement.dataset.eink).toBe("on");
    expect(document.documentElement.dataset.einkAmbient).toBe("sunlight");
  });

  it("marks mono-images row muted while E-Ink is off and auto-enables E-Ink on click", () => {
    render(<DisplayModeControls />);

    const monoSwitch = screen.getByRole("switch", {
      name: en.eink.monoImagesLabel,
    });
    const monoRow = monoSwitch.closest(".eink-switch-row");
    expect(monoRow?.classList.contains("is-muted")).toBe(true);
    expect(useEinkMode.getState().enabled).toBe(false);
    expect(useEinkMode.getState().monoImages).toBe(true);

    fireEvent.click(monoSwitch);
    expect(useEinkMode.getState().enabled).toBe(true);
    expect(useEinkMode.getState().monoImages).toBe(false);
    expect(document.documentElement.dataset.eink).toBe("on");
    expect(document.documentElement.dataset.einkMonoImages).toBe("off");
    expect(monoRow?.classList.contains("is-muted")).toBe(false);
  });

  it("switches cleanly between E-Ink and Reflective LCD panels", () => {
    render(
      <>
        <DisplayModeControls />
        <EinkOverlay />
        <ReflectiveLcdOverlay />
      </>,
    );

    expect(screen.queryByTestId("lcd-overlay")).toBeNull();

    // Enable E-Ink -> its overlay mounts.
    fireEvent.click(screen.getByRole("switch", { name: en.eink.enableLabel }));
    expect(screen.getByTestId("eink-overlay")).toBeTruthy();

    // Click Cool Silver FSTN panel -> enables Reflective LCD, disables E-Ink, swaps overlay.
    const silverBtn = document.querySelector(
      '[data-lcd-panel-btn="silver-fstn"]',
    ) as HTMLButtonElement;
    expect(silverBtn).toBeTruthy();
    fireEvent.click(silverBtn);

    expect(useReflectiveLcd.getState().enabled).toBe(true);
    expect(useReflectiveLcd.getState().panel).toBe("silver-fstn");
    expect(useEinkMode.getState().enabled).toBe(false);
    expect(screen.queryByTestId("eink-overlay")).toBeNull();
    expect(
      screen.getByTestId("lcd-overlay").getAttribute("data-lcd-panel"),
    ).toBe("silver-fstn");
    expect(screen.getByText(en.lcd.sectionTitle)).toBeTruthy();
    expect(screen.getByText(en.lcd.sectionSubtitle)).toBeTruthy();
  });

  it("resets Reflective LCD panel back to default while keeping LCD enabled and E-Ink untouched", () => {
    // Customize E-Ink ambient while E-Ink is off
    useEinkMode.setState({
      ...DEFAULT_EINK_STATE,
      enabled: false,
      ambient: "lamp",
    });
    render(<DisplayModeControls />);

    const silverBtn = document.querySelector(
      '[data-lcd-panel-btn="silver-fstn"]',
    ) as HTMLButtonElement;
    fireEvent.click(silverBtn);
    expect(useReflectiveLcd.getState().enabled).toBe(true);
    expect(useReflectiveLcd.getState().panel).toBe("silver-fstn");
    expect(document.documentElement.dataset.lcdPanel).toBe("silver-fstn");

    fireEvent.click(screen.getByRole("button", { name: en.eink.reset }));

    expect(useReflectiveLcd.getState().enabled).toBe(true);
    expect(useReflectiveLcd.getState().panel).toBe(
      DEFAULT_REFLECTIVE_LCD_STATE.panel,
    );
    expect(document.documentElement.dataset.lcdPanel).toBe(
      DEFAULT_REFLECTIVE_LCD_STATE.panel,
    );
    const persisted = window.localStorage.getItem(REFLECTIVE_LCD_STORAGE_KEY);
    expect(persisted).toContain(DEFAULT_REFLECTIVE_LCD_STATE.panel);
    // E-Ink settings remain untouched when LCD is active
    expect(useEinkMode.getState().ambient).toBe("lamp");
    expect(useEinkMode.getState().enabled).toBe(false);
  });

  it("resets both E-Ink and Reflective LCD defaults without enabling either when both are off", () => {
    useEinkMode.setState({
      ...DEFAULT_EINK_STATE,
      enabled: false,
      brightness: 42,
      ambient: "sunlight",
    });
    useReflectiveLcd.setState({
      ...DEFAULT_REFLECTIVE_LCD_STATE,
      enabled: false,
      panel: "silver-fstn",
    });

    render(<DisplayModeControls />);
    fireEvent.click(screen.getByRole("button", { name: en.eink.reset }));

    expect(useEinkMode.getState().enabled).toBe(false);
    expect(useEinkMode.getState().brightness).toBe(
      DEFAULT_EINK_STATE.brightness,
    );
    expect(useEinkMode.getState().ambient).toBe(DEFAULT_EINK_STATE.ambient);
    expect(useReflectiveLcd.getState().enabled).toBe(false);
    expect(useReflectiveLcd.getState().panel).toBe(
      DEFAULT_REFLECTIVE_LCD_STATE.panel,
    );
  });

  it("disables backdrop blur across modal overlays in einkMode.css and reflectiveLcd.css", () => {
    const einkCss = readFileSync(
      resolve(process.cwd(), "src/einkMode.css"),
      "utf8",
    );
    const lcdCss = readFileSync(
      resolve(process.cwd(), "src/reflectiveLcd.css"),
      "utf8",
    );

    for (const css of [einkCss, lcdCss]) {
      expect(css).toContain("[data-papr-overlay]");
      expect(css).toContain('[class*="-backdrop"]');
      expect(css).toContain("backdrop-filter: none;");
      expect(css).toContain(".reading-analytics-window-btn.is-active");
    }
  });
});
