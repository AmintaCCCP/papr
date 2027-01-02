// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import type {
  AutoTagBackfillReport,
  AutoTagSettings,
  AutoTagSettingsSnapshot,
  ManagedTagItem,
  ManagedTagsSnapshot,
  MergeTagsResult,
  TagConflict,
} from "../lib/autoTagTypes";
import AutoTagSettingsSection from "./AutoTagSettingsSection";

const mocks = vi.hoisted(() => {
  let snapshot: AutoTagSettingsSnapshot = {
    settings: {
      enabled: false,
      mode: "local_embedding",
      sourceScope: "existing_and_builtin",
      maxTagsPerArticle: 3,
      similarityThreshold: 0.78,
      autoOnIngest: true,
      llmFallbackEnabled: false,
      llmDailyLimit: 20,
    },
    untaggedCount: 25,
    embeddingEngine: "builtin",
    embeddingReady: true,
    embeddingIndexedCount: 100,
    embeddingTotalEligible: 100,
  };

  let managedTags: ManagedTagItem[] = [];
  let customClusters: Array<{
    suggestedTargetId: number;
    suggestedTargetName: string;
    memberTagIds: number[];
    memberTagNames: string[];
    reason: string;
  }> | null = null;
  let nextId = 20;

  const makeClusters = () => {
    if (customClusters) return customClusters;
    const ai = managedTags.find((t) => t.name === "AI");
    const cnAi = managedTags.find((t) => t.name === "人工智能");
    if (ai && cnAi) {
      return [
        {
          suggestedTargetId: ai.id,
          suggestedTargetName: ai.name,
          memberTagIds: [ai.id, cnAi.id],
          memberTagNames: [ai.name, cnAi.name],
          reason: "synonym_cluster",
        },
      ];
    }
    return [];
  };

  const seedLargeTags = (count: number) => {
    const items: ManagedTagItem[] = [];
    for (let i = 1; i <= count; i += 1) {
      items.push({
        id: i,
        name:
          i === 1
            ? "AI"
            : i === 2
              ? "Alpha-Topic"
              : i === 3
                ? "Beta-Topic"
                : i === 4
                  ? "Zeta-Canonical"
                  : `Topic-${String(i).padStart(4, "0")}`,
        color: "indigo",
        position: i - 1,
        articleCount: i === 1 ? 150 : i % 5 === 0 ? 0 : (i % 40) + 1,
        aliases:
          i === 2
            ? ["alpha-synonym"]
            : i === 3
              ? ["beta-synonym"]
              : i === 4
                ? ["zeta-alias"]
                : i % 4 === 0
                  ? [`alias-${i}`]
                  : [],
      });
    }
    managedTags = items;
    customClusters = Array.from({ length: 8 }, (_, idx) => {
      const a = items[10 + idx * 2];
      const b = items[11 + idx * 2];
      return {
        suggestedTargetId: a.id,
        suggestedTargetName: a.name,
        memberTagIds: [a.id, b.id],
        memberTagNames: [a.name, b.name],
        reason: "synonym_cluster",
      };
    });
  };

  const reset = (overrides?: Partial<AutoTagSettingsSnapshot>) => {
    snapshot = {
      settings: {
        enabled: false,
        mode: "local_embedding",
        sourceScope: "existing_and_builtin",
        maxTagsPerArticle: 3,
        similarityThreshold: 0.78,
        autoOnIngest: true,
        llmFallbackEnabled: false,
        llmDailyLimit: 20,
      },
      untaggedCount: 25,
      embeddingEngine: "builtin",
      embeddingReady: true,
      embeddingIndexedCount: 100,
      embeddingTotalEligible: 100,
      ...overrides,
    };
    nextId = 20;
    customClusters = null;
    managedTags = [
      {
        id: 1,
        name: "AI",
        color: "indigo",
        position: 0,
        articleCount: 24,
        aliases: ["LLM", "大模型"],
      },
      {
        id: 2,
        name: "人工智能",
        color: "amber",
        position: 1,
        articleCount: 6,
        aliases: ["AI研究"],
      },
      {
        id: 3,
        name: "Web",
        color: "teal",
        position: 2,
        articleCount: 15,
        aliases: ["Frontend", "前端"],
      },
    ];
  };

  return {
    reset,
    seedLargeTags,
    getAutoTagSettings: vi.fn(async () => ({
      ...snapshot,
      settings: { ...snapshot.settings },
    })),
    saveAutoTagSettings: vi.fn(async (next: AutoTagSettings) => {
      snapshot = { ...snapshot, settings: { ...next } };
      return { ...snapshot, settings: { ...snapshot.settings } };
    }),
    runAutoTagBackfill: vi.fn(
      async (_limit?: number): Promise<AutoTagBackfillReport> => {
        snapshot = { ...snapshot, untaggedCount: 3 };
        return {
          processed: 25,
          taggedArticles: 22,
          addedTags: 41,
          skipped: 3,
          l1Hits: 28,
          l2Hits: 13,
          embeddingUsed: true,
        };
      },
    ),
    listManagedTags: vi.fn(
      async (): Promise<ManagedTagsSnapshot> => ({
        tags: managedTags.map((t) => ({ ...t, aliases: [...t.aliases] })),
        duplicateClusters: makeClusters(),
      }),
    ),
    checkTagConflicts: vi.fn(
      async (
        name: string,
        _aliases: string[],
        excludeTagId?: number | null,
      ): Promise<TagConflict[]> => {
        const lower = name.trim().toLowerCase();
        const out: TagConflict[] = [];
        for (const t of managedTags) {
          if (excludeTagId != null && t.id === excludeTagId) continue;
          if (t.name.toLowerCase() === lower) {
            out.push({
              kind: "exact_name",
              conflictingTagId: t.id,
              conflictingTagName: t.name,
              matchedTerm: name.trim(),
            });
          } else if (lower === "machine learning" && t.name === "AI") {
            out.push({
              kind: "builtin_synonym",
              conflictingTagId: t.id,
              conflictingTagName: t.name,
              matchedTerm: "AI",
            });
          }
        }
        return out;
      },
    ),
    createManagedTag: vi.fn(
      async (
        name: string,
        color: string | null,
        aliases: string[],
      ): Promise<ManagedTagItem> => {
        const item: ManagedTagItem = {
          id: nextId++,
          name: name.trim(),
          color: color ?? "clay",
          position: managedTags.length,
          articleCount: 0,
          aliases,
        };
        managedTags = [...managedTags, item];
        return item;
      },
    ),
    updateManagedTag: vi.fn(
      async (
        id: number,
        name: string,
        color: string | null,
        aliases: string[],
      ): Promise<ManagedTagItem> => {
        let updated: ManagedTagItem | null = null;
        managedTags = managedTags.map((t) => {
          if (t.id !== id) return t;
          updated = {
            ...t,
            name: name.trim(),
            color: color ?? t.color,
            aliases,
          };
          return updated;
        });
        return updated as unknown as ManagedTagItem;
      },
    ),
    deleteManagedTag: vi.fn(async (id: number): Promise<void> => {
      managedTags = managedTags.filter((t) => t.id !== id);
    }),
    mergeManagedTags: vi.fn(
      async (
        targetId: number,
        sourceIds: number[],
      ): Promise<MergeTagsResult> => {
        const target = managedTags.find((t) => t.id === targetId);
        if (!target) throw new Error("tagNotFound");
        const sources = managedTags.filter(
          (t) => t.id !== targetId && sourceIds.includes(t.id),
        );
        const migratedArticles = sources.reduce(
          (sum, s) => sum + s.articleCount,
          0,
        );
        const addedAliases = sources.map((s) => s.name);
        const nextTarget: ManagedTagItem = {
          ...target,
          articleCount: target.articleCount + migratedArticles,
          aliases: [...target.aliases, ...addedAliases],
        };
        const srcSet = new Set(sourceIds);
        managedTags = managedTags
          .filter((t) => !srcSet.has(t.id))
          .map((t) => (t.id === targetId ? nextTarget : t));
        return {
          target: nextTarget,
          mergedCount: sources.length,
          migratedArticles,
          addedAliases,
        };
      },
    ),
    retagExistingArticles: vi.fn(
      async (
        limit = 500,
        clearLegacyTags = false,
      ): Promise<AutoTagBackfillReport> => ({
        processed: Math.min(128, limit),
        taggedArticles: 49,
        addedTags: 76,
        skipped: 79,
        l1Hits: 17,
        l2Hits: 59,
        embeddingUsed: true,
        clearedTags: clearLegacyTags ? 230 : 115,
      }),
    ),
  };
});

vi.mock("../lib/autoTagTypes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/autoTagTypes")>();
  return {
    ...actual,
    getAutoTagSettings: mocks.getAutoTagSettings,
    saveAutoTagSettings: mocks.saveAutoTagSettings,
    runAutoTagBackfill: mocks.runAutoTagBackfill,
    retagExistingArticles: mocks.retagExistingArticles,
    listManagedTags: mocks.listManagedTags,
    checkTagConflicts: mocks.checkTagConflicts,
    createManagedTag: mocks.createManagedTag,
    updateManagedTag: mocks.updateManagedTag,
    deleteManagedTag: mocks.deleteManagedTag,
    mergeManagedTags: mocks.mergeManagedTags,
  };
});

function renderSection(onToast = vi.fn()) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    onToast,
    ...render(
      <QueryClientProvider client={qc}>
        <AutoTagSettingsSection onToast={onToast} />
      </QueryClientProvider>,
    ),
  };
}

describe("AutoTagSettingsSection", () => {
  beforeEach(async () => {
    mocks.reset();
    vi.clearAllMocks();
    await i18n.changeLanguage("en");
  });

  afterEach(() => {
    cleanup();
  });

  it("renders readiness status and expands controls when enabled", async () => {
    const { getByText, getByRole, queryByRole, onToast } = renderSection();

    await waitFor(() => {
      expect(getByText(/Local embeddings ready/)).toBeTruthy();
    });

    // Mode select is hidden while disabled.
    expect(queryByRole("combobox")).toBeNull();

    const enableToggle = getByRole("checkbox", {
      name: /Enable auto-tagging/i,
    });
    fireEvent.click(enableToggle);

    await waitFor(() => {
      expect(mocks.saveAutoTagSettings).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: true }),
      );
      expect(getByRole("combobox")).toBeTruthy();
    });
    expect(onToast).toHaveBeenCalledWith("Auto-tagging settings saved");
  });

  it("switches engine mode and hides similarity threshold in rules_only mode", async () => {
    mocks.reset({
      settings: {
        enabled: true,
        mode: "local_embedding",
        sourceScope: "existing_and_builtin",
        maxTagsPerArticle: 3,
        similarityThreshold: 0.78,
        autoOnIngest: true,
        llmFallbackEnabled: false,
        llmDailyLimit: 20,
      },
    });
    const { getByRole, queryByLabelText, getByText } = renderSection();

    await waitFor(() => {
      expect(getByRole("combobox")).toBeTruthy();
    });
    expect(queryByLabelText(/Semantic similarity threshold/i)).not.toBeNull();

    fireEvent.change(getByRole("combobox"), {
      target: { value: "rules_only" },
    });

    await waitFor(() => {
      expect(mocks.saveAutoTagSettings).toHaveBeenCalledWith(
        expect.objectContaining({ mode: "rules_only" }),
      );
      expect(queryByLabelText(/Semantic similarity threshold/i)).toBeNull();
    });

    fireEvent.change(getByRole("combobox"), {
      target: { value: "hybrid" },
    });

    await waitFor(() => {
      expect(getByText(/Optional L3 LLM fallback is disabled/i)).toBeTruthy();
    });
  });

  it("executes one-click backfill and renders live statistics", async () => {
    mocks.reset({
      settings: {
        enabled: true,
        mode: "local_embedding",
        sourceScope: "existing_and_builtin",
        maxTagsPerArticle: 3,
        similarityThreshold: 0.78,
        autoOnIngest: true,
        llmFallbackEnabled: false,
        llmDailyLimit: 20,
      },
    });
    const { getByRole, getByText } = renderSection();

    const backfillBtn = await waitFor(() =>
      getByRole("button", { name: /Auto-tag untagged articles/i }),
    );
    fireEvent.click(backfillBtn);

    await waitFor(() => {
      expect(mocks.runAutoTagBackfill).toHaveBeenCalledWith(200);
      expect(
        getByText(
          /Processed 25 · Tagged 22 · Added 41 tags \(L1 rules 28 \/ L2 vectors 13\)/,
        ),
      ).toBeTruthy();
    });
  });

  it("shows fallback status badge when local embeddings are not ready", async () => {
    mocks.reset({
      embeddingEngine: "disabled",
      embeddingReady: false,
      embeddingIndexedCount: 0,
      embeddingTotalEligible: 50,
    });
    const { getByText } = renderSection();

    await waitFor(() => {
      expect(getByText(/Local embedding model not ready/i)).toBeTruthy();
    });
  });

  it("supports creating a canonical tag with synonym warning, editing, and deleting with confirmation", async () => {
    const { getByRole, getByLabelText, getByText, getAllByRole, onToast } =
      renderSection();

    await waitFor(() => {
      expect(getByText("Canonical Tags & Synonyms")).toBeTruthy();
      expect(getByText("Web")).toBeTruthy();
    });

    // Open Add Tag form and verify live synonym warning
    fireEvent.click(getByRole("button", { name: /\+ Add tag/i }));
    const nameInput = getByLabelText(/Canonical name/i);
    fireEvent.change(nameInput, { target: { value: "Machine Learning" } });

    await waitFor(() => {
      expect(getByText(/Synonymous with existing tag "AI"/i)).toBeTruthy();
    });

    // Enter a clean canonical tag name + aliases + color and submit
    fireEvent.change(nameInput, { target: { value: "Systems" } });
    fireEvent.change(getByLabelText(/Synonyms \/ aliases/i), {
      target: { value: "Rust, Compilers" },
    });
    fireEvent.click(getByRole("button", { name: /Choose color pine/i }));
    fireEvent.click(getByRole("button", { name: /^Create tag$/i }));

    await waitFor(() => {
      expect(mocks.createManagedTag).toHaveBeenCalledWith("Systems", "pine", [
        "Rust",
        "Compilers",
      ]);
      expect(getByText("Systems")).toBeTruthy();
    });
    expect(onToast).toHaveBeenCalledWith('Created canonical tag "Systems"');

    // Edit the first tag ("AI")
    const editButtons = getAllByRole("button", { name: /^Edit$/i });
    fireEvent.click(editButtons[0]);
    fireEvent.change(getByLabelText(/Canonical name/i), {
      target: { value: "AI & Agents" },
    });
    fireEvent.click(getByRole("button", { name: /^Save changes$/i }));

    await waitFor(() => {
      expect(mocks.updateManagedTag).toHaveBeenCalledWith(
        1,
        "AI & Agents",
        "indigo",
        ["LLM", "大模型"],
      );
      expect(getByText("AI & Agents")).toBeTruthy();
    });

    // Delete "Web" with inline confirmation showing linked article count
    const deleteButtons = getAllByRole("button", { name: /^Delete$/i });
    fireEvent.click(deleteButtons[2]);
    expect(
      getByText(/Delete "Web"\? This removes tag links from 15 articles/i),
    ).toBeTruthy();
    fireEvent.click(getByRole("button", { name: /Confirm delete/i }));

    await waitFor(() => {
      expect(mocks.deleteManagedTag).toHaveBeenCalledWith(3);
    });
  });

  it("supports one-click duplicate cluster merge and manual multi-tag merge", async () => {
    const { getByRole, getByText, queryByText, onToast } = renderSection();

    // Duplicate banner for AI + 人工智能 should appear immediately
    await waitFor(() => {
      expect(
        getByText(/Synonym \/ duplicate tags detected: AI, 人工智能/i),
      ).toBeTruthy();
    });

    fireEvent.click(getByRole("button", { name: /Merge now/i }));

    await waitFor(() => {
      expect(mocks.mergeManagedTags).toHaveBeenCalledWith(1, [2]);
      expect(
        queryByText(/Synonym \/ duplicate tags detected: AI, 人工智能/i),
      ).toBeNull();
    });
    expect(onToast).toHaveBeenCalledWith(
      expect.stringContaining('Merged 1 tags into "AI"'),
    );

    // Manual multi-tag merge: merge Web (3) into AI (1)
    fireEvent.click(getByRole("button", { name: /^Merge tags$/i }));
    fireEvent.click(
      getByRole("checkbox", { name: /Select tag AI for merge/i }),
    );
    fireEvent.click(
      getByRole("checkbox", { name: /Select tag Web for merge/i }),
    );

    fireEvent.click(getByRole("button", { name: /Confirm merge/i }));

    await waitFor(() => {
      expect(mocks.mergeManagedTags).toHaveBeenCalledWith(1, [3]);
    });
  });

  it("handles 1,000 tags with bounded DOM pagination, search by name/alias, filters, sort, and collapsible duplicates", async () => {
    mocks.seedLargeTags(1000);
    const { container, getByRole, getByLabelText, getByText } = renderSection();

    await waitFor(() => {
      expect(getByText("1000 / 1000")).toBeTruthy();
    });

    // DOM node count is strictly bounded (page size = 50, never 1000 rows).
    expect(container.querySelectorAll(".tag-manager-row").length).toBe(50);
    expect(getByText(/Showing 1–50 of 1000 · Page 1\/20/)).toBeTruthy();

    // Duplicate clusters section shows only 2 banners initially out of 8.
    expect(container.querySelectorAll(".tag-manager-dup-banner").length).toBe(
      2,
    );
    fireEvent.click(getByRole("button", { name: /Collapse/i }));
    expect(container.querySelectorAll(".tag-manager-dup-banner").length).toBe(
      0,
    );

    // Next page advances window to 51-100.
    fireEvent.click(getByRole("button", { name: /^Next$/i }));
    await waitFor(() => {
      expect(getByText(/Showing 51–100 of 1000 · Page 2\/20/)).toBeTruthy();
      expect(container.querySelectorAll(".tag-manager-row").length).toBe(50);
    });

    // Search by alias matches Alpha-Topic immediately.
    const searchInput = getByLabelText(/Search canonical tags or aliases/i);
    fireEvent.change(searchInput, { target: { value: "alpha-synonym" } });
    await waitFor(() => {
      expect(getByText("1 / 1000")).toBeTruthy();
      expect(getByText("Alpha-Topic")).toBeTruthy();
    });

    // Clear search and filter by zero-article tags (200 out of 1000).
    fireEvent.click(getByRole("button", { name: /Clear tag search/i }));
    await waitFor(() => {
      expect(getByText("1000 / 1000")).toBeTruthy();
    });
    fireEvent.click(getByRole("button", { name: /Zero articles/i }));
    await waitFor(() => {
      expect(getByText("200 / 1000")).toBeTruthy();
      expect(container.querySelectorAll(".tag-manager-row").length).toBe(50);
    });

    // Filter by duplicate clusters (8 pairs = 16 tags).
    fireEvent.click(getByRole("button", { name: /Duplicate clusters/i }));
    await waitFor(() => {
      expect(getByText("16 / 1000")).toBeTruthy();
    });

    // Reset to All and sort by Name A-Z -> AI & Alpha-Topic appear first.
    fireEvent.click(getByRole("button", { name: /^All/i }));
    fireEvent.click(getByRole("button", { name: /Name A–Z/i }));
    await waitFor(() => {
      const firstRowName =
        container.querySelector(".tag-manager-name")?.textContent;
      expect(firstRowName).toBe("AI");
    });
  });

  it("supports single-row Merge into… with searchable capped picker and cross-search bulk merge", async () => {
    mocks.seedLargeTags(800);
    const { container, getByRole, getByLabelText, getByText } = renderSection();

    await waitFor(() => {
      expect(getByText("800 / 800")).toBeTruthy();
    });

    // Search for Beta-Topic and open single-row "Merge into…".
    const searchInput = getByLabelText(/Search canonical tags or aliases/i);
    fireEvent.change(searchInput, { target: { value: "Beta-Topic" } });
    await waitFor(() => {
      expect(getByText("1 / 800")).toBeTruthy();
    });

    fireEvent.click(getByRole("button", { name: /Merge into…/i }));

    // Ensure NO native <select> is used for picking target tags.
    expect(container.querySelector(".tag-manager-panel select")).toBeNull();

    // Focus searchable picker -> options are capped at 50 with truncation hint.
    const pickerInput = getByLabelText(/Search target canonical tag/i);
    fireEvent.focus(pickerInput);
    await waitFor(() => {
      expect(container.querySelectorAll(".tag-target-option").length).toBe(50);
      expect(getByText(/Showing first 50 of 799 matches/i)).toBeTruthy();
    });

    // Type alias "zeta-alias" and select Zeta-Canonical via keyboard Enter.
    fireEvent.change(pickerInput, { target: { value: "zeta-alias" } });
    await waitFor(() => {
      expect(container.querySelectorAll(".tag-target-option").length).toBe(1);
    });
    fireEvent.keyDown(pickerInput, { key: "Enter" });
    fireEvent.click(getByRole("button", { name: /Confirm merge/i }));

    await waitFor(() => {
      expect(mocks.mergeManagedTags).toHaveBeenCalledWith(4, [3]);
    });

    // Bulk merge preserving selection across different search queries.
    fireEvent.click(getByRole("button", { name: /Clear tag search/i }));
    fireEvent.click(getByRole("button", { name: /^Merge tags$/i }));

    // Select Alpha-Topic under search "Alpha-Topic"
    fireEvent.change(searchInput, { target: { value: "Alpha-Topic" } });
    await waitFor(() => {
      expect(
        getByRole("checkbox", { name: /Select tag Alpha-Topic for merge/i }),
      ).toBeTruthy();
    });
    fireEvent.click(
      getByRole("checkbox", { name: /Select tag Alpha-Topic for merge/i }),
    );

    // Switch search to "Topic-0050" and select it too — Alpha-Topic stays selected!
    fireEvent.change(searchInput, { target: { value: "Topic-0050" } });
    await waitFor(() => {
      expect(
        getByRole("checkbox", { name: /Select tag Topic-0050 for merge/i }),
      ).toBeTruthy();
    });
    fireEvent.click(
      getByRole("checkbox", { name: /Select tag Topic-0050 for merge/i }),
    );

    expect(getByText("2 selected")).toBeTruthy();

    // Pick target "AI" via searchable picker (even though AI wasn't checked!)
    const bulkPicker = getByLabelText(/Search target canonical tag/i);
    fireEvent.focus(bulkPicker);
    fireEvent.change(bulkPicker, { target: { value: "AI" } });
    await waitFor(() => {
      expect(getByRole("option", { name: /^AI/i })).toBeTruthy();
    });
    fireEvent.click(getByRole("option", { name: /^AI/i }));

    fireEvent.click(getByRole("button", { name: /Confirm merge/i }));
    await waitFor(() => {
      expect(mocks.mergeManagedTags).toHaveBeenCalledWith(1, [2, 50]);
    });
  });

  it("executes retag with running state, clear-legacy checkbox, empty state, and error handling", async () => {
    mocks.reset({
      settings: {
        enabled: true,
        mode: "local_embedding",
        sourceScope: "existing_and_builtin",
        maxTagsPerArticle: 3,
        similarityThreshold: 0.78,
        autoOnIngest: true,
        llmFallbackEnabled: false,
        llmDailyLimit: 20,
      },
    });
    const { getByRole, getByText, queryByText, onToast } = renderSection();

    const retagBtn = await waitFor(() =>
      getByRole("button", { name: /Re-tag articles/i }),
    );
    const clearLegacyCheckbox = getByRole("checkbox", {
      name: /Also clear legacy tags/i,
    }) as HTMLInputElement;
    expect(clearLegacyCheckbox.checked).toBe(false);

    // Pause first retag call to verify running state and disabled controls.
    const deferred: { resolve?: (report: AutoTagBackfillReport) => void } = {};
    mocks.retagExistingArticles.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        }),
    );

    fireEvent.click(retagBtn);

    await waitFor(() => {
      expect(retagBtn.textContent).toBe("Re-tagging…");
      expect(retagBtn.getAttribute("aria-busy")).toBe("true");
      expect((retagBtn as HTMLButtonElement).disabled).toBe(true);
      expect(clearLegacyCheckbox.disabled).toBe(true);
    });

    deferred.resolve?.({
      processed: 128,
      taggedArticles: 49,
      addedTags: 76,
      skipped: 79,
      l1Hits: 17,
      l2Hits: 59,
      embeddingUsed: true,
      clearedTags: 115,
    });

    await waitFor(() => {
      expect(mocks.retagExistingArticles).toHaveBeenCalledWith(500, false);
      expect(
        getByText(
          /Cleared 115 · Processed 128 · Tagged 49 · Added 76 tags \(L1 rules 17 \/ L2 vectors 59\)/,
        ),
      ).toBeTruthy();
      expect((retagBtn as HTMLButtonElement).disabled).toBe(false);
    });

    // Check legacy-clear option and verify clearLegacyTags=true is passed.
    fireEvent.click(clearLegacyCheckbox);
    expect(clearLegacyCheckbox.checked).toBe(true);
    fireEvent.click(retagBtn);

    await waitFor(() => {
      expect(mocks.retagExistingArticles).toHaveBeenCalledWith(500, true);
      expect(getByText(/Cleared 230 · Processed 128/)).toBeTruthy();
    });

    // Empty retag result shows empty feedback copy.
    mocks.retagExistingArticles.mockResolvedValueOnce({
      processed: 20,
      taggedArticles: 0,
      addedTags: 0,
      skipped: 20,
      l1Hits: 0,
      l2Hits: 0,
      embeddingUsed: true,
      clearedTags: 5,
    });
    fireEvent.click(retagBtn);
    await waitFor(() => {
      expect(
        getByText(/Cleared 5 · Processed 20 articles; no new tags matched/),
      ).toBeTruthy();
    });

    // Error clears the previous success banner and displays error feedback.
    mocks.retagExistingArticles.mockRejectedValueOnce(
      new Error("retag failed"),
    );
    fireEvent.click(retagBtn);
    await waitFor(() => {
      expect(getByText("retag failed")).toBeTruthy();
      expect(queryByText(/Cleared 5 · Processed 20/)).toBeNull();
      expect(onToast).toHaveBeenCalledWith("retag failed");
    });
  });
});
