// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import MutePhrasePopover from "./MutePhrasePopover";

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
  createRule: vi.fn<typeof import("../api").createRule>(async () => 42),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    createRule: h.createRule,
  };
});

beforeEach(async () => {
  await i18n.changeLanguage("en");
  h.createRule.mockReset().mockResolvedValue(42);
});

afterEach(() => {
  cleanup();
});

describe("MutePhrasePopover", () => {
  it("creates a timed skip rule in one click for all feeds by default", async () => {
    const qc = new QueryClient();
    const onClose = vi.fn();
    const onMuted = vi.fn();

    const { getByRole } = render(
      <QueryClientProvider client={qc}>
        <MutePhrasePopover
          phrase="spoilers"
          x={200}
          y={200}
          feedId={7}
          feedTitle="Cinema"
          onClose={onClose}
          onMuted={onMuted}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(getByRole("button", { name: "1 week" }));

    await waitFor(() => expect(h.createRule).toHaveBeenCalledTimes(1));
    const [
      name,
      feedId,
      conditions,
      action,
      rewrites,
      expiresAt,
      actionConfig,
    ] = h.createRule.mock.calls[0];
    expect(name).toBe("spoilers");
    expect(feedId).toBeNull();
    expect(conditions).toEqual([
      [{ field: "any", operator: "contains", value: "spoilers" }],
    ]);
    expect(action).toBe("skip");
    expect(rewrites).toEqual([]);
    expect(typeof expiresAt).toBe("string");
    expect(Date.parse(expiresAt as string)).toBeGreaterThan(Date.now());
    expect(actionConfig).toBeNull();
    expect(onMuted).toHaveBeenCalledWith("spoilers");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("supports scoping to the current feed and forever duration", async () => {
    const qc = new QueryClient();
    const onClose = vi.fn();
    const onMuted = vi.fn();

    const { getByRole } = render(
      <QueryClientProvider client={qc}>
        <MutePhrasePopover
          phrase="rumor"
          x={200}
          y={200}
          feedId={7}
          feedTitle="Cinema"
          onClose={onClose}
          onMuted={onMuted}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(getByRole("button", { name: "This feed" }));
    fireEvent.click(getByRole("button", { name: "Forever" }));

    await waitFor(() => expect(h.createRule).toHaveBeenCalledTimes(1));
    const [, feedId, , action, , expiresAt] = h.createRule.mock.calls[0];
    expect(feedId).toBe(7);
    expect(action).toBe("skip");
    expect(expiresAt).toBeNull();
  });
});
