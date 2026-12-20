// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import MutePhrasePopover from "./MutePhrasePopover";

const h = vi.hoisted(() => ({
  createRule: vi.fn<typeof import("../api").createRule>(async () => 42),
  markRuleMatchesRead: vi.fn<typeof import("../api").markRuleMatchesRead>(
    async () => [101, 102],
  ),
  applyRuleToExisting: vi.fn<typeof import("../api").applyRuleToExisting>(
    async () => 0,
  ),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    createRule: h.createRule,
    markRuleMatchesRead: h.markRuleMatchesRead,
    applyRuleToExisting: h.applyRuleToExisting,
  };
});

beforeEach(async () => {
  await i18n.changeLanguage("en");
  h.createRule.mockReset().mockResolvedValue(42);
  h.markRuleMatchesRead.mockReset().mockResolvedValue([101, 102]);
  h.applyRuleToExisting.mockReset().mockResolvedValue(0);
});

afterEach(() => {
  cleanup();
});

describe("MutePhrasePopover", () => {
  it("creates a timed skip rule and backfills matching unread articles by default", async () => {
    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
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

    const toggle = getByRole("checkbox", {
      name: "Also hide matching unread articles now",
    }) as HTMLInputElement;
    expect(toggle.checked).toBe(true);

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

    // Never permanently deletes via applyRuleToExisting; marks unread as read instead.
    expect(h.applyRuleToExisting).not.toHaveBeenCalled();
    expect(h.markRuleMatchesRead).toHaveBeenCalledWith(null, [
      [{ field: "any", operator: "contains", value: "spoilers" }],
    ]);

    const invalidatedKeys = invalidateSpy.mock.calls.map(
      (call) => (call[0] as { queryKey?: unknown[] })?.queryKey?.[0],
    );
    expect(invalidatedKeys).toEqual(
      expect.arrayContaining([
        "rules",
        "ruleActions",
        "articles",
        "counts",
        "feeds",
      ]),
    );

    expect(onMuted).toHaveBeenCalledWith({
      phrase: "spoilers",
      ruleId: 42,
      affectedArticleIds: [101, 102],
      backfilled: true,
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("creates a future-only skip rule when backfill toggle is unchecked", async () => {
    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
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

    fireEvent.click(
      getByRole("checkbox", {
        name: "Also hide matching unread articles now",
      }),
    );
    fireEvent.click(getByRole("button", { name: "This feed" }));
    fireEvent.click(getByRole("button", { name: "Forever" }));

    await waitFor(() => expect(h.createRule).toHaveBeenCalledTimes(1));
    const [, feedId, , action, , expiresAt] = h.createRule.mock.calls[0];
    expect(feedId).toBe(7);
    expect(action).toBe("skip");
    expect(expiresAt).toBeNull();
    expect(h.markRuleMatchesRead).not.toHaveBeenCalled();
    expect(h.applyRuleToExisting).not.toHaveBeenCalled();

    const invalidatedKeys = invalidateSpy.mock.calls.map(
      (call) => (call[0] as { queryKey?: unknown[] })?.queryKey?.[0],
    );
    expect(invalidatedKeys).toContain("rules");
    expect(invalidatedKeys).toContain("ruleActions");
    expect(invalidatedKeys).not.toContain("articles");

    expect(onMuted).toHaveBeenCalledWith({
      phrase: "rumor",
      ruleId: 42,
      affectedArticleIds: [],
      backfilled: false,
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
