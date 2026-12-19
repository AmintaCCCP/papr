// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { interleaveBilingualHtml } from "./bilingualHtml";

describe("interleaveBilingualHtml", () => {
  it("interleaves translated paragraphs, headings, lists, blockquotes, and figcaptions while skipping code and bare images", () => {
    const source = `<div>
      <h2>Heading</h2>
      <p>First paragraph.</p>
      <pre><code>const x = 1;</code></pre>
      <p><img src="https://example.com/a.png"></p>
      <ul><li>Item one</li><li>Item two</li></ul>
      <blockquote><p>Quoted line</p></blockquote>
      <figure><img src="https://example.com/b.png"><figcaption>Caption text</figcaption></figure>
    </div>`;

    const out = interleaveBilingualHtml(source, {
      b0: "<h2>标题</h2>",
      b1: "<p>第一段。</p>",
      b2: "<li>第一项</li>",
      b3: "<li>第二项</li>",
      b4: "<blockquote><p>引用内容</p></blockquote>",
      b5: "<figcaption>图注文本</figcaption>",
    });

    const doc = new DOMParser().parseFromString(out, "text/html");
    const trs = Array.from(doc.body.querySelectorAll(".papr-bilingual-tr"));
    expect(trs.map((el) => el.getAttribute("data-bilingual-key"))).toEqual([
      "b0",
      "b1",
      "b2",
      "b3",
      "b4",
      "b5",
    ]);

    // Heading translation sits directly after <h2> and unwraps duplicate heading tag.
    const h2 = doc.body.querySelector("h2");
    expect(h2?.nextElementSibling?.textContent?.trim()).toBe("标题");
    expect(h2?.nextElementSibling?.querySelector("h2")).toBeNull();

    // Code block and bare image are untouched and have no translation siblings.
    const pre = doc.body.querySelector("pre");
    expect(pre?.textContent).toBe("const x = 1;");
    expect(
      pre?.nextElementSibling?.classList.contains("papr-bilingual-tr"),
    ).toBe(false);

    // List items keep translation inside <li> without nested <li>.
    const lis = Array.from(doc.body.querySelectorAll("li"));
    expect(lis).toHaveLength(2);
    expect(
      lis[0].querySelector(".papr-bilingual-li")?.textContent?.trim(),
    ).toBe("第一项");
    expect(lis[0].querySelector("li")).toBeNull();

    // Figcaption keeps translation inside <figcaption> and image remains intact.
    const fig = doc.body.querySelector("figure");
    expect(fig?.querySelector("img")?.getAttribute("src")).toBe(
      "https://example.com/b.png",
    );
    expect(
      fig
        ?.querySelector("figcaption .papr-bilingual-caption")
        ?.textContent?.trim(),
    ).toBe("图注文本");
  });

  it("handles partial streaming blocks and batch fallback entries cleanly without misaligning later blocks", () => {
    const source = "<p>One</p><p>Two</p><p>Three</p><p>Four</p>";
    // Simulate batch 1 (b0, b1) falling back to a single combined blob on b1,
    // while batch 2 (b2, b3) is aligned.
    const out = interleaveBilingualHtml(source, {
      b0: "",
      b1: "<p>一</p><p>二</p>",
      b2: "<p>三</p>",
      b3: "<p>四</p>",
    });
    const doc = new DOMParser().parseFromString(out, "text/html");
    const trs = Array.from(doc.body.querySelectorAll(".papr-bilingual-tr"));
    expect(trs.map((el) => el.getAttribute("data-bilingual-key"))).toEqual([
      "b1",
      "b2",
      "b3",
    ]);
    expect(trs[1].textContent?.trim()).toBe("三");
    expect(trs[2].textContent?.trim()).toBe("四");
  });

  it("interleaves tweet card bodies inside .x-tweet-body without altering author chrome", () => {
    const card =
      '<div class="x-tweet"><div class="x-tweet-head"><span class="x-author"><strong>Jack</strong><span class="x-handle">@jack</span></span></div><div class="x-tweet-body">Hello <a href="https://example.com">link</a></div><blockquote class="x-quote"><div class="x-tweet-head">Orig</div><div class="x-tweet-body">Quoted body</div></blockquote></div>';

    const out = interleaveBilingualHtml(card, {
      t0: '你好 <a href="https://example.com">链接</a>',
      t1: "引用正文",
    });

    const doc = new DOMParser().parseFromString(out, "text/html");
    expect(doc.body.querySelector(".x-author")?.textContent).toBe("Jack@jack");
    const bodies = Array.from(doc.body.querySelectorAll(".x-tweet-body"));
    expect(bodies).toHaveLength(2);
    expect(
      bodies[0].querySelector(".papr-bilingual-tweet-tr")?.textContent?.trim(),
    ).toBe("你好 链接");
    expect(
      bodies[1].querySelector(".papr-bilingual-tweet-tr")?.textContent?.trim(),
    ).toBe("引用正文");
  });

  it("returns source unchanged when blocks map is empty", () => {
    const source = "<p>Hello</p>";
    expect(interleaveBilingualHtml(source, {})).toBe(source);
  });
});
