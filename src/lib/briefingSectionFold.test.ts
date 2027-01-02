import { describe, expect, it } from "vitest";
import { parseBriefingSections } from "./briefingSectionFold";

describe("parseBriefingSections", () => {
  it("splits lead block and multiple ## themed sections", () => {
    const md = [
      "Today's highlights across 12 articles.",
      "",
      "## AI Infrastructure",
      "- New inference engine [Article A](papr://article/101)",
      "- Quantization benchmarks improve throughput.",
      "",
      "## Systems & Compilers",
      "- Incremental linker cuts build time by 40% [Article B](papr://article/202)",
    ].join("\n");

    const parsed = parseBriefingSections(md);
    expect(parsed.leadMarkdown).toBe("Today's highlights across 12 articles.");
    expect(parsed.sections).toHaveLength(2);
    expect(parsed.sections[0].title).toBe("AI Infrastructure");
    expect(parsed.sections[0].bodyMarkdown).toContain("papr://article/101");
    expect(parsed.sections[0].previewText).toContain("New inference engine");
    expect(parsed.sections[1].title).toBe("Systems & Compilers");
    expect(parsed.sections[1].bodyMarkdown).toContain("papr://article/202");
  });

  it("does not split on ## lines inside fenced code blocks", () => {
    const md = [
      "## First Section",
      "Intro text.",
      "```markdown",
      "## Not a real section heading",
      "```",
      "~~~md",
      "## Also inside tilde fence",
      "~~~",
      "",
      "## Second Section",
      "### Nested H3 stays inside section",
      "Closing note.",
    ].join("\n");

    const parsed = parseBriefingSections(md);
    expect(parsed.sections).toHaveLength(2);
    expect(parsed.sections[0].title).toBe("First Section");
    expect(parsed.sections[0].bodyMarkdown).toContain(
      "## Not a real section heading",
    );
    expect(parsed.sections[0].bodyMarkdown).toContain(
      "## Also inside tilde fence",
    );
    expect(parsed.sections[1].title).toBe("Second Section");
    expect(parsed.sections[1].bodyMarkdown).toContain(
      "### Nested H3 stays inside section",
    );
  });

  it("handles briefings with zero or one ## heading gracefully", () => {
    expect(parseBriefingSections("")).toEqual({
      leadMarkdown: "",
      sections: [],
    });

    const single = parseBriefingSections("Just a paragraph without headings.");
    expect(single.leadMarkdown).toBe("Just a paragraph without headings.");
    expect(single.sections).toHaveLength(0);

    const oneHeading = parseBriefingSections("## Only One\nSome details.");
    expect(oneHeading.sections).toHaveLength(1);
    expect(oneHeading.sections[0].title).toBe("Only One");
  });
});
