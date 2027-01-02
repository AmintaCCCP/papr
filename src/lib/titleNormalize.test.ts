import { describe, expect, it } from "vitest";
import { normalizeTitle, unwrapEscapedCdata } from "./titleNormalize";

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
  it("cleans CDATA, HTML tags, double-encoded entities, and whitespace", () => {
    expect(
      normalizeTitle("  <![CDATA[<b>Release</b> &amp;quot;2.0&amp;quot;]]>  "),
    ).toBe('Release "2.0"');
    expect(normalizeTitle("Line 1\r\n\tLine 2\u00a0\u3000Line 3")).toBe(
      "Line 1 Line 2 Line 3",
    );
    expect(
      normalizeTitle(
        "<code>Vec&lt;T&gt;</code> &amp;amp; a &lt; b &#39;ok&#39;&nbsp;!",
      ),
    ).toBe("Vec<T> & a < b 'ok' !");
    expect(
      normalizeTitle("Hello<br/>World <span>inline</span> un<b>der</b>line"),
    ).toBe("Hello World inline underline");
  });

  it("preserves legitimate math comparisons and generic type syntax", () => {
    expect(normalizeTitle("Why a < b && Vec<T> and Box<B> matter")).toBe(
      "Why a < b && Vec<T> and Box<B> matter",
    );
  });
});
