import { describe, expect, it } from "vitest";
import { normalizeTitle, unwrapEscapedCdata } from "./titleNormalize";
import fixtures from "./titleNormalizeFixtures.json";

describe("unwrapEscapedCdata", () => {
  it("strips literal, nested, adjacent, and entity-escaped CDATA wrappers", () => {
    expect(unwrapEscapedCdata("Plain title")).toBe("Plain title");
    expect(unwrapEscapedCdata("<![CDATA[Hello World]]>")).toBe("Hello World");
    expect(unwrapEscapedCdata("<![CDATA[<![CDATA[Nested]]>]]>")).toBe("Nested");
    expect(unwrapEscapedCdata("&lt;![CDATA[Double Escaped]]&gt;")).toBe(
      "Double Escaped",
    );
    expect(unwrapEscapedCdata("<![CDATA[Part 1 ]]><![CDATA[Part 2]]>")).toBe(
      "Part 1 Part 2",
    );
  });
});

describe("normalizeTitle", () => {
  it("matches all shared Rust/TS parity fixtures", () => {
    expect(fixtures.length).toBeGreaterThan(0);
    for (const c of fixtures) {
      expect(normalizeTitle(c.input), `fixture: ${c.name}`).toBe(c.expected);
      // Verify cached lookup returns identical output.
      expect(normalizeTitle(c.input), `cached fixture: ${c.name}`).toBe(
        c.expected,
      );
    }
  });
});
