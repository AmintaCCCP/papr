// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { Row, Segmented, Select, Slider, Toggle } from "./SettingsControls";
import TriageDedupSettingsSection from "./TriageDedupSettingsSection";

const h = vi.hoisted(() => {
  if (
    typeof globalThis.localStorage === "undefined" ||
    typeof globalThis.localStorage?.getItem !== "function"
  ) {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
        clear: () => store.clear(),
      },
    });
  }

  return {
    getSetting: vi.fn(async (_key: string): Promise<string | null> => null),
    setSetting: vi.fn(async (_key: string, _value: string) => {}),
    refreshTray: vi.fn(async () => {}),
    triageListInterestSignals: vi.fn(async () => []),
  };
});

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    getSetting: h.getSetting,
    setSetting: h.setSetting,
    refreshTray: h.refreshTray,
    triageListInterestSignals: h.triageListInterestSignals,
  };
});

function renderTriageSection() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TriageDedupSettingsSection onToast={() => {}} />
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  h.getSetting.mockReset().mockImplementation(async (key: string) => {
    if (key === "triage_high_threshold") return "7.5";
    if (key === "triage_low_threshold") return "5.5";
    if (key === "triage_auto_on_refresh") return "0";
    return null;
  });
  h.setSetting.mockReset().mockResolvedValue(undefined);
  h.refreshTray.mockReset().mockResolvedValue(undefined);
  h.triageListInterestSignals.mockReset().mockResolvedValue([]);
});

afterEach(cleanup);

describe("SettingsControls", () => {
  it("Row injects aria-label, supports custom classes, and skips Fragment/button", () => {
    const { container } = render(
      <>
        <Row
          label="Auto refresh"
          desc="Poll feeds"
          className="extra-row"
          controlClassName="extra-control"
        >
          <Toggle checked={true} onChange={() => {}} />
        </Row>
        <Row label="Model status">
          <>
            <span>Ready</span>
            <button type="button">Delete</button>
          </>
        </Row>
        <Row label="Action row">
          <button type="button">Download</button>
        </Row>
      </>,
    );

    const rows = container.querySelectorAll(".settings-row");
    expect(rows[0].className).toBe("settings-row extra-row");
    expect(rows[0].querySelector(".settings-row-control")?.className).toBe(
      "settings-row-control extra-control",
    );
    const checkbox = rows[0].querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    )!;
    expect(checkbox.getAttribute("aria-label")).toBe("Auto refresh");

    const downloadBtn = rows[2].querySelector("button")!;
    expect(downloadBtn.getAttribute("aria-label")).toBeNull();
  });

  it("Toggle defaults to s-toggle and supports custom className and id", () => {
    const onChange = vi.fn();
    const { container } = render(
      <>
        <Toggle checked={false} onChange={onChange} id="t1" />
        <Toggle
          checked={true}
          onChange={onChange}
          className="rsshub-toggle"
          aria-label="Route enabled"
        />
      </>,
    );

    const [first, second] = container.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    expect(first.className).toBe("s-toggle");
    expect(first.id).toBe("t1");
    expect(second.className).toBe("rsshub-toggle");
    expect(second.getAttribute("aria-label")).toBe("Route enabled");
    fireEvent.click(first);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("Select renders readonly options and forwards id and changes", () => {
    const onChange = vi.fn();
    const options = [
      { value: "fast", label: "Fast" },
      { value: "strong", label: "Strong" },
    ] as const;
    const { container } = render(
      <Select
        id="tier-select"
        value="fast"
        options={options}
        onChange={onChange}
        aria-label="Tier"
      />,
    );

    const select =
      container.querySelector<HTMLSelectElement>("select.s-select")!;
    expect(select.id).toBe("tier-select");
    expect(select.getAttribute("aria-label")).toBe("Tier");
    fireEvent.change(select, { target: { value: "strong" } });
    expect(onChange).toHaveBeenCalledWith("strong");
  });

  it("Segmented supports numeric options, undefined value, type=button, and aria-pressed", () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <Segmented<14 | 30>
        value={14}
        options={[
          { value: 14, label: "14d" },
          { value: 30, label: "30d" },
        ]}
        onChange={onChange}
        aria-label="Window"
      />,
    );

    const group = container.querySelector(".s-seg")!;
    expect(group.getAttribute("role")).toBe("group");
    expect(group.getAttribute("aria-label")).toBe("Window");
    const buttons = group.querySelectorAll("button");
    expect(buttons[0].type).toBe("button");
    expect(buttons[0].className).toBe("on");
    expect(buttons[0].getAttribute("aria-pressed")).toBe("true");
    expect(buttons[1].getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(buttons[1]);
    expect(onChange).toHaveBeenCalledWith(30);

    rerender(
      <Segmented<14 | 30>
        value={undefined}
        options={[
          { value: 14, label: "14d" },
          { value: 30, label: "30d" },
        ]}
        onChange={onChange}
        aria-label="Window"
      />,
    );
    for (const btn of container.querySelectorAll(".s-seg button")) {
      expect(btn.className).toBe("");
      expect(btn.getAttribute("aria-pressed")).toBe("false");
    }
  });

  it("Slider emits aria-valuetext, hides .s-value when showValue=false, and commits on PageUp/PageDown/pointerUp only", () => {
    const onCommit = vi.fn();
    const { container, rerender } = render(
      <Slider
        value={16}
        min={12}
        max={24}
        unit="px"
        onCommit={onCommit}
        aria-label="Font size"
      />,
    );

    const input = container.querySelector<HTMLInputElement>("input.s-slider")!;
    expect(input.getAttribute("aria-valuetext")).toBe("16px");
    expect(container.querySelector(".s-value")?.textContent).toBe("16px");

    fireEvent.keyUp(input, { key: "Tab" });
    expect(onCommit).not.toHaveBeenCalled();

    fireEvent.keyUp(input, { key: "PageUp" });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenLastCalledWith(16);

    fireEvent.keyUp(input, { key: "PageDown" });
    expect(onCommit).toHaveBeenCalledTimes(2);

    fireEvent.pointerUp(input);
    expect(onCommit).toHaveBeenCalledTimes(3);

    rerender(
      <Slider
        value={16}
        min={12}
        max={24}
        showValue={false}
        onCommit={onCommit}
        aria-label="Font size"
      />,
    );
    expect(container.querySelector(".s-value")).toBeNull();
  });

  it("TriageDedupSettingsSection sliders emit aria-valuetext, render .s-value, commit on PageUp/PageDown, and clamp high/low", async () => {
    const { container } = renderTriageSection();

    const sliders = await waitFor(() => {
      const els =
        container.querySelectorAll<HTMLInputElement>("input.s-slider");
      expect(els).toHaveLength(2);
      expect(els[0].disabled).toBe(false);
      return els;
    });

    const [highSlider, lowSlider] = sliders;
    const values = Array.from(container.querySelectorAll(".s-value")).map(
      (el) => el.textContent,
    );
    expect(values).toEqual(["7.5", "5.5"]);
    expect(highSlider.getAttribute("aria-valuetext")).toBe("7.5");
    expect(lowSlider.getAttribute("aria-valuetext")).toBe("5.5");

    // Lowering high to 6.0 clamps low from 5.5 down to 5.0.
    fireEvent.change(highSlider, { target: { value: "6" } });
    expect(highSlider.getAttribute("aria-valuetext")).toBe("6");
    expect(lowSlider.getAttribute("aria-valuetext")).toBe("5");

    fireEvent.keyUp(highSlider, { key: "PageDown" });
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith("triage_high_threshold", "6");
      expect(h.setSetting).toHaveBeenCalledWith("triage_low_threshold", "5");
    });

    // Attempting to raise low to 5.5 while high is 6.0 stays clamped at 5.0.
    h.setSetting.mockClear();
    fireEvent.change(lowSlider, { target: { value: "5.5" } });
    expect(lowSlider.getAttribute("aria-valuetext")).toBe("5");

    fireEvent.keyUp(lowSlider, { key: "PageUp" });
    await waitFor(() => {
      expect(h.setSetting).toHaveBeenCalledWith("triage_low_threshold", "5");
    });
  });
});
