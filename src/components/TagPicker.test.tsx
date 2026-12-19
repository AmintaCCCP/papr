// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import TagPicker from "./TagPicker";

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listTags: vi.fn().mockResolvedValue([]),
  };
});

describe("TagPicker", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  afterEach(cleanup);

  it("exposes a localized accessible label and hover tooltip on the create tag button", () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { getByRole } = render(
      <QueryClientProvider client={qc}>
        <TagPicker
          articleId={1}
          attached={[]}
          x={100}
          y={100}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );

    const createBtn = getByRole("button", { name: "Create tag" });
    expect(createBtn.getAttribute("title")).toBe("Create tag");
  });
});
