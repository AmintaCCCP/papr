// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import { useUi } from "../store";
import type { BudgetStatus } from "../types";
import BudgetGuardBanner from "./BudgetGuardBanner";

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
  return { handlers: [] as ((e: { payload: BudgetStatus }) => void)[] };
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_name: string, cb: (e: { payload: BudgetStatus }) => void) => {
    h.handlers.push(cb);
    return () => {};
  },
}));

const status = (s: BudgetStatus["state"]): BudgetStatus => ({
  state: s,
  usedUsd: 6.52,
  limitUsd: 8,
  pct: 81.5,
  fallbackModel: s === "exceeded_fallback" ? "qwen2.5:7b" : null,
});

beforeEach(() => {
  useUi.setState({
    budgetBanner: null,
    budgetWarningDismissed: false,
    budgetBypassOnce: false,
  });
});

afterEach(cleanup);

describe("BudgetGuardBanner", () => {
  it("renders the soft warning with a dismiss control", () => {
    useUi.setState({ budgetBanner: status("warning") });
    const { container, getByText } = render(<BudgetGuardBanner />);
    expect(container.querySelector(".budget-banner.is-warn")).not.toBeNull();
    expect(container.textContent).toContain("$6.52");

    fireEvent.click(getByText(i18n.t("budget.banner.dismiss")));
    expect(useUi.getState().budgetWarningDismissed).toBe(true);
  });

  it("renders the fallback state and arms the one-shot bypass", () => {
    useUi.setState({ budgetBanner: status("exceeded_fallback") });
    const { container, getByText } = render(<BudgetGuardBanner />);
    expect(
      container.querySelector(".budget-banner.is-fallback"),
    ).not.toBeNull();
    expect(container.textContent).toContain("qwen2.5:7b");

    fireEvent.click(getByText(i18n.t("budget.banner.allowOnce")));
    expect(useUi.getState().takeBudgetBypass()).toBe(true);
    // One-shot: a second take must not bypass again.
    expect(useUi.getState().takeBudgetBypass()).toBe(false);
  });

  it("renders the blocked state as an alert with no dismiss", () => {
    useUi.setState({ budgetBanner: status("exceeded_blocked") });
    const { container, queryByText } = render(<BudgetGuardBanner />);
    const el = container.querySelector(".budget-banner.is-blocked");
    expect(el).not.toBeNull();
    expect(el!.getAttribute("role")).toBe("alert");
    expect(queryByText(i18n.t("budget.banner.dismiss"))).toBeNull();
    expect(queryByText(i18n.t("budget.banner.allowOnce"))).not.toBeNull();
  });

  it("renders nothing under the warn threshold", () => {
    useUi.setState({ budgetBanner: status("ok") });
    const { container } = render(<BudgetGuardBanner />);
    expect(container.querySelector(".budget-banner")).toBeNull();
  });
});
