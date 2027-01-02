// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  classifyBodyImage,
  parseLargestSrcsetUrl,
  resolveOriginalImageUrl,
  stripThumbnailParams,
} from "./imageUrl";

describe("parseLargestSrcsetUrl", () => {
  it("picks the widest candidate from width descriptors", () => {
    const srcset =
      "https://cdn.example.com/photo-400.jpg 400w, https://cdn.example.com/photo-1600.jpg 1600w, https://cdn.example.com/photo-800.jpg 800w";
    expect(parseLargestSrcsetUrl(srcset)).toBe(
      "https://cdn.example.com/photo-1600.jpg",
    );
  });

  it("picks the highest density descriptor and resolves relative paths", () => {
    const srcset = "/img/a-1x.png 1x, /img/a-3x.png 3x, /img/a-2x.png 2x";
    expect(parseLargestSrcsetUrl(srcset, "https://blog.example.com/p/1")).toBe(
      "https://blog.example.com/img/a-3x.png",
    );
  });
});

describe("stripThumbnailParams", () => {
  it("removes resize query parameters on allowlisted CDN hosts", () => {
    expect(
      stripThumbnailParams(
        "https://i0.wp.com/blog.example.com/media/photo.jpg?w=600&quality=75&fit=cover",
      ),
    ).toBe("https://i0.wp.com/blog.example.com/media/photo.jpg");

    expect(
      stripThumbnailParams(
        "https://images.unsplash.com/photo-1234?w=800&q=80&auto=format&fit=crop",
      ),
    ).toBe("https://images.unsplash.com/photo-1234");
  });

  it("removes explicit cloud-storage processor params regardless of host", () => {
    expect(
      stripThumbnailParams(
        "https://assets.example.com/media/photo.jpg?x-oss-process=image/resize,w_600",
      ),
    ).toBe("https://assets.example.com/media/photo.jpg");
  });

  it("leaves generic query parameters untouched on unknown hosts", () => {
    const unknownProxy =
      "https://proxy.example.com/media/photo.jpg?s=600&size=medium&v=2";
    expect(stripThumbnailParams(unknownProxy)).toBe(unknownProxy);

    const unknownHashCdn =
      "https://cdn.example.com/media/photo.jpg?w=600&hash=deadbeef";
    expect(stripThumbnailParams(unknownHashCdn)).toBe(unknownHashCdn);
  });

  it("upgrades pbs.twimg.com size params to orig", () => {
    expect(
      stripThumbnailParams(
        "https://pbs.twimg.com/media/ABC123?format=jpg&name=small",
      ),
    ).toBe("https://pbs.twimg.com/media/ABC123?format=jpg&name=orig");
  });

  it("unwraps Cloudflare image resizing paths", () => {
    expect(
      stripThumbnailParams(
        "https://blog.example.com/cdn-cgi/image/width=640,quality=75/uploads/hero.png",
      ),
    ).toBe("https://blog.example.com/uploads/hero.png");
  });

  it("strips Qiniu/COS imageView2 query strings", () => {
    expect(
      stripThumbnailParams(
        "https://assets.example.com/cover.png?imageView2/2/w/640",
      ),
    ).toBe("https://assets.example.com/cover.png");
  });

  it("leaves signed URLs untouched so signatures remain valid", () => {
    const signed =
      "https://images.unsplash.com/private/img.jpg?w=640&X-Amz-Signature=deadbeef&Expires=999999";
    expect(stripThumbnailParams(signed)).toBe(signed);
  });
});

describe("resolveOriginalImageUrl", () => {
  it("prefers data-original over thumbnail src", () => {
    const img = document.createElement("img");
    img.setAttribute("src", "https://cdn.example.com/thumb.jpg?w=320");
    img.setAttribute("data-original", "https://cdn.example.com/full-res.jpg");
    expect(resolveOriginalImageUrl(img)).toBe(
      "https://cdn.example.com/full-res.jpg",
    );
  });

  it("prefers parent anchor href when it links directly to an image", () => {
    const link = document.createElement("a");
    link.setAttribute("href", "https://cdn.example.com/original-2400.png");
    const img = document.createElement("img");
    img.setAttribute("src", "https://cdn.example.com/thumb-400.png");
    link.appendChild(img);
    expect(resolveOriginalImageUrl(img)).toBe(
      "https://cdn.example.com/original-2400.png",
    );
  });

  it("selects largest srcset candidate when no data-original is present", () => {
    const img = document.createElement("img");
    img.setAttribute("src", "https://cdn.example.com/pic-400.webp");
    img.setAttribute(
      "srcset",
      "https://cdn.example.com/pic-400.webp 400w, https://cdn.example.com/pic-2000.webp 2000w",
    );
    expect(resolveOriginalImageUrl(img)).toBe(
      "https://cdn.example.com/pic-2000.webp",
    );
  });
});

describe("classifyBodyImage", () => {
  it("classifies small icons and emoji as inline", () => {
    const icon = document.createElement("img");
    icon.setAttribute("width", "20");
    icon.setAttribute("height", "20");
    expect(classifyBodyImage(icon)).toBe("inline");

    const emoji = document.createElement("img");
    emoji.className = "emoji";
    expect(classifyBodyImage(emoji)).toBe("inline");
  });

  it("classifies inline badges inside text paragraphs as inline", () => {
    const p = document.createElement("p");
    p.appendChild(document.createTextNode("Build status: "));
    const badge = document.createElement("img");
    badge.setAttribute("width", "110");
    badge.setAttribute("height", "24");
    p.appendChild(badge);
    expect(classifyBodyImage(badge)).toBe("inline");
  });

  it("classifies standalone narrow illustrations as small and wide photos as large", () => {
    const small = document.createElement("img");
    small.setAttribute("width", "240");
    small.setAttribute("height", "180");
    expect(classifyBodyImage(small)).toBe("small");

    const large = document.createElement("img");
    large.setAttribute("width", "1200");
    large.setAttribute("height", "800");
    expect(classifyBodyImage(large)).toBe("large");
  });

  it("classifies high-resolution avatars with small HTML width/height attributes as inline", () => {
    const avatar = document.createElement("img");
    avatar.setAttribute("width", "42");
    avatar.setAttribute("height", "42");
    Object.defineProperty(avatar, "naturalWidth", { value: 460 });
    Object.defineProperty(avatar, "naturalHeight", { value: 460 });
    expect(classifyBodyImage(avatar)).toBe("inline");

    const tinyWidth = document.createElement("img");
    tinyWidth.setAttribute("width", "32");
    Object.defineProperty(tinyWidth, "naturalWidth", { value: 512 });
    Object.defineProperty(tinyWidth, "naturalHeight", { value: 512 });
    expect(classifyBodyImage(tinyWidth)).toBe("inline");

    const mediumConstrained = document.createElement("img");
    mediumConstrained.setAttribute("width", "72");
    mediumConstrained.setAttribute("height", "72");
    Object.defineProperty(mediumConstrained, "naturalWidth", { value: 512 });
    Object.defineProperty(mediumConstrained, "naturalHeight", { value: 512 });
    expect(classifyBodyImage(mediumConstrained)).toBe("small");
  });

  it("prioritizes whitelisted data-papr-img-role over high-resolution natural dimensions", () => {
    for (const role of ["icon", "avatar", "badge"] as const) {
      const img = document.createElement("img");
      img.dataset.paprImgRole = role;
      Object.defineProperty(img, "naturalWidth", { value: 512 });
      Object.defineProperty(img, "naturalHeight", { value: 512 });
      expect(classifyBodyImage(img)).toBe("inline");
    }

    const unknownRole = document.createElement("img");
    unknownRole.dataset.paprImgRole = "hero";
    Object.defineProperty(unknownRole, "naturalWidth", { value: 1200 });
    Object.defineProperty(unknownRole, "naturalHeight", { value: 800 });
    expect(classifyBodyImage(unknownRole)).toBe("large");
  });
});
