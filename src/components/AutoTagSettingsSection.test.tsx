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
  let nextId = 20;

  const makeClusters = () => {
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
  };
});

vi.mock("../lib/autoTagTypes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/autoTagTypes")>();
  return {
    ...actual,
    getAutoTagSettings: mocks.getAutoTagSettings,
    saveAutoTagSettings: mocks.saveAutoTagSettings,
    runAutoTagBackfill: mocks.runAutoTagBackfill,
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
});
