/** Lightweight synchronous URL helpers for article images (kept separate from
 *  heavy copy/save actions so Reader's hover/context-menu checks don't pull
 *  canvas/clipboard/download code into the startup entry chunk). */

/** Resolve a raw image `src` (possibly relative) against the article URL while
 *  leaving `data:` and `blob:` URLs intact. */
export function resolveArticleImageUrl(
  raw: string,
  articleUrl?: string | null,
): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^(data:|blob:)/i.test(trimmed)) return trimmed;
  try {
    return articleUrl
      ? new URL(trimmed, articleUrl).href
      : new URL(trimmed).href;
  } catch {
    return trimmed;
  }
}

/** Whether a resolved URL is an http(s) image URL (required by Eagle). */
export function isHttpImageUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}

/** Whether a resolved URL can be copied or saved locally (`http(s)`, `data:image/`, or `blob:`). */
export function isActionableImageUrl(url: string): boolean {
  const trimmed = url.trim();
  return (
    /^https?:\/\//i.test(trimmed) ||
    /^data:image\/[a-z0-9.+-]+/i.test(trimmed) ||
    /^blob:/i.test(trimmed)
  );
}

const IMAGE_FILE_EXT_RE = /\.(?:jpe?g|png|webp|avif|gif|bmp|svg)(?:$|[?#])/i;

const SIGNED_PARAM_NAMES = new Set([
  "signature",
  "sig",
  "x-amz-signature",
  "x-amz-credential",
  "x-goog-signature",
  "expires",
  "token",
  "auth_key",
  "sign",
  "policy",
  "key-pair-id",
  "hdnts",
  "hmac",
  "hash",
]);

/** Explicit cloud-storage image processing query parameter names that are
 *  unambiguous vendor directives (never generic application parameters). */
const EXPLICIT_PROCESSOR_QUERY_PARAMS = new Set([
  "x-oss-process",
  "imagemogr2",
  "imageview2",
  "imageprocess",
]);

/** Known image CDN hosts and the specific resize/quality query params that are
 *  safe to strip on each host to request the original full-resolution asset. */
const KNOWN_CDN_RESIZE_RULES: ReadonlyArray<{
  matchHost: (host: string) => boolean;
  params: ReadonlySet<string>;
}> = [
  {
    // WordPress / Jetpack Photon (`i0.wp.com` .. `i3.wp.com`, `*.wordpress.com`)
    matchHost: (h) =>
      h === "wp.com" ||
      h.endsWith(".wp.com") ||
      h === "wordpress.com" ||
      h.endsWith(".wordpress.com"),
    params: new Set(["w", "h", "resize", "fit", "crop", "quality", "zoom"]),
  },
  {
    // Unsplash / Imgix (`images.unsplash.com`, `*.imgix.net`)
    matchHost: (h) => h === "images.unsplash.com" || h.endsWith(".imgix.net"),
    params: new Set(["w", "h", "q", "fit", "crop", "dpr", "auto"]),
  },
  {
    // Contentful (`images.ctfassets.net`)
    matchHost: (h) => h === "images.ctfassets.net",
    params: new Set(["w", "h", "q", "fit", "f", "fm"]),
  },
  {
    // Sanity (`cdn.sanity.io`)
    matchHost: (h) => h === "cdn.sanity.io",
    params: new Set(["w", "h", "q", "fit", "dpr", "auto"]),
  },
  {
    // Pexels (`images.pexels.com`)
    matchHost: (h) => h === "images.pexels.com",
    params: new Set(["w", "h", "dpr", "auto", "cs", "fit"]),
  },
  {
    // Shopify (`cdn.shopify.com`)
    matchHost: (h) => h === "cdn.shopify.com",
    params: new Set(["width", "height", "crop"]),
  },
];

/** Parse an HTML `srcset` attribute and return the highest-resolution candidate URL. */
export function parseLargestSrcsetUrl(
  srcset: string | null | undefined,
  articleUrl?: string | null,
): string | null {
  if (!srcset) return null;
  let bestUrl: string | null = null;
  let bestScore = -1;

  // Split candidates on commas that are followed by whitespace + URL (avoiding
  // commas embedded inside CDN transform paths like `w_600,c_limit`).
  const entries = srcset.split(
    /,(?=\s*(?:https?:\/\/|\/\/|\/|data:|blob:|[^\s,]+\s+\d))/i,
  );
  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const parts = entry.split(/\s+/);
    const candidateRaw = parts[0];
    if (!candidateRaw) continue;
    const descriptor = parts[1] ?? "";
    let score = 1;
    const widthMatch = /^(\d+(?:\.\d+)?)w$/i.exec(descriptor);
    const densityMatch = /^(\d+(?:\.\d+)?)x$/i.exec(descriptor);
    if (widthMatch) {
      score = Number.parseFloat(widthMatch[1]);
    } else if (densityMatch) {
      // Scale density descriptors so 2x/3x beat bare 1x entries while staying
      // comparable if mixed.
      score = Number.parseFloat(densityMatch[1]) * 1000;
    }
    if (score >= bestScore) {
      const resolved = resolveArticleImageUrl(candidateRaw, articleUrl);
      if (resolved) {
        bestScore = score;
        bestUrl = resolved;
      }
    }
  }
  return bestUrl;
}

/** Attempt to upgrade known CDN thumbnail/resized image URLs to their original
 *  high-resolution URL while leaving signed URLs untouched. */
export function stripThumbnailParams(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return trimmed;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }

  // Never alter signed/tokenized URLs — stripping params breaks auth signatures.
  for (const key of parsed.searchParams.keys()) {
    if (SIGNED_PARAM_NAMES.has(key.toLowerCase())) {
      return trimmed;
    }
  }

  const host = parsed.hostname.toLowerCase();

  // X / Twitter pbs.twimg.com: upgrade `name=small|medium|large|360x360` -> `name=orig`.
  if (host === "pbs.twimg.com") {
    const nameParam = parsed.searchParams.get("name");
    if (nameParam && nameParam.toLowerCase() !== "orig") {
      parsed.searchParams.set("name", "orig");
      return parsed.href;
    }
  }

  // Cloudflare Image Resizing: `/cdn-cgi/image/<options>/<origin-url>`
  const cfMatch = /^\/cdn-cgi\/image\/[^/]+\/(.+)$/i.exec(parsed.pathname);
  if (cfMatch) {
    const inner = cfMatch[1];
    if (/^https?:\/\//i.test(inner)) {
      return inner;
    }
    parsed.pathname = inner.startsWith("/") ? inner : `/${inner}`;
    return parsed.href;
  }

  // Substack CDN proxy: `/image/fetch/w_600,c_limit,.../https%3A%2F%2F...`
  const substackMatch = /^\/image\/fetch\/[^/]+\/(https?(?:%3A|:).+)$/i.exec(
    parsed.pathname,
  );
  if (substackMatch) {
    try {
      const decoded = decodeURIComponent(substackMatch[1]);
      if (/^https?:\/\//i.test(decoded)) return decoded;
    } catch {
      /* ignore malformed encoding */
    }
  }

  // WordPress / Jetpack / Ghost / general resize query params
  // Also handle bare `?imageView2/...` or `?imageMogr2/...` query strings (Qiniu / COS).
  if (/^\?(?:imageView2|imageMogr2)\//i.test(parsed.search)) {
    parsed.search = "";
    return parsed.href;
  }

  // WeChat `mmbiz.qpic.cn`: `/640` suffix -> `/0` (original) and strip `tp=webp`.
  if (host.endsWith("qpic.cn") || host.endsWith("qlogo.cn")) {
    if (/\/640$/.test(parsed.pathname)) {
      parsed.pathname = parsed.pathname.replace(/\/640$/, "/0");
    }
    parsed.searchParams.delete("tp");
    parsed.searchParams.delete("wxfrom");
    return parsed.href;
  }

  let changed = false;
  const cdnRule = KNOWN_CDN_RESIZE_RULES.find((rule) => rule.matchHost(host));
  for (const key of Array.from(parsed.searchParams.keys())) {
    const lower = key.toLowerCase();
    if (
      EXPLICIT_PROCESSOR_QUERY_PARAMS.has(lower) ||
      cdnRule?.params.has(lower)
    ) {
      parsed.searchParams.delete(key);
      changed = true;
    }
  }
  return changed ? parsed.href : trimmed;
}

const ORIGINAL_SRC_ATTRS = [
  "data-original",
  "data-orig-src",
  "data-original-src",
  "data-full-src",
  "data-full-url",
  "data-large-src",
  "data-raw-src",
  "data-hi-res-src",
  "data-zoom-src",
  "data-src",
] as const;

/** Resolve the highest-resolution original image URL for an `<img>` element in
 *  the reader body. Checks explicit original-image data attributes, direct
 *  parent `<a href>` image links, `<picture>` / `srcset` largest candidates,
 *  and strips known CDN thumbnail resize parameters when safe. */
export function resolveOriginalImageUrl(
  img: HTMLImageElement,
  articleUrl?: string | null,
): string {
  // 1. Explicit original / high-res data attributes.
  for (const attr of ORIGINAL_SRC_ATTRS) {
    const val = img.getAttribute(attr)?.trim();
    if (val && !/^data:image\/svg\+xml/i.test(val)) {
      const resolved = resolveArticleImageUrl(val, articleUrl);
      if (resolved) return stripThumbnailParams(resolved);
    }
  }

  // 2. Parent anchor linking directly to an image asset.
  const parentLink = img.closest<HTMLAnchorElement>("a[href]");
  const linkHref = parentLink?.getAttribute("href")?.trim();
  if (linkHref && IMAGE_FILE_EXT_RE.test(linkHref)) {
    const resolved = resolveArticleImageUrl(linkHref, articleUrl);
    if (resolved && isHttpImageUrl(resolved)) {
      return stripThumbnailParams(resolved);
    }
  }

  // 3. Highest-resolution candidate from `<picture><source srcset>` or `img[srcset]`.
  const picture = img.closest("picture");
  if (picture) {
    const sources = Array.from(picture.querySelectorAll("source[srcset]"));
    for (const source of sources) {
      const candidate = parseLargestSrcsetUrl(
        source.getAttribute("srcset"),
        articleUrl,
      );
      if (candidate) return stripThumbnailParams(candidate);
    }
  }
  const srcsetCandidate = parseLargestSrcsetUrl(
    img.getAttribute("srcset"),
    articleUrl,
  );
  if (srcsetCandidate) {
    return stripThumbnailParams(srcsetCandidate);
  }

  // 4. Fallback to original pre-proxy src or current src, stripping CDN thumb params.
  const raw =
    img.dataset.paprSrc || img.getAttribute("src") || img.currentSrc || "";
  const resolved = resolveArticleImageUrl(raw, articleUrl);
  return resolved ? stripThumbnailParams(resolved) : "";
}

export type BodyImageKind = "inline" | "small" | "large";

const INLINE_CLASS_RE =
  /\b(?:emoji|wp-smiley|smiley|emoticon|icon|badge|avatar|inline-img|latex|tex|math)\b/i;

function parsePositiveAttrDim(
  img: HTMLImageElement,
  attr: "width" | "height",
): number | null {
  const raw = img.getAttribute(attr)?.trim();
  if (!raw) return null;
  const match = /^(\d+(?:\.\d+)?)(?:px)?$/i.exec(raw);
  if (!match) return null;
  const n = Number.parseFloat(match[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function hasInlineTextSiblings(img: HTMLImageElement): boolean {
  const host = img.closest("button.reader-img-trigger") ?? img;
  const parent = host.parentElement;
  if (!parent) return false;
  const tag = parent.tagName.toLowerCase();
  if (
    ![
      "p",
      "li",
      "span",
      "a",
      "td",
      "th",
      "dd",
      "dt",
      "blockquote",
      "em",
      "strong",
      "code",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
    ].includes(tag)
  ) {
    return false;
  }
  for (const child of Array.from(parent.childNodes)) {
    if (child === host) continue;
    if (
      child.nodeType === Node.TEXT_NODE &&
      (child.textContent ?? "").trim().length > 0
    ) {
      return true;
    }
    if (
      child.nodeType === Node.ELEMENT_NODE &&
      (child as HTMLElement).tagName.toLowerCase() !== "br" &&
      (child.textContent ?? "").trim().length > 0
    ) {
      return true;
    }
  }
  return false;
}

const SMALL_IMAGE_ROLES = new Set(["icon", "avatar", "badge"]);

/** Classify a rendered article body image so small icons, emoji, badges, and
 *  narrow illustrations keep their page-constrained or natural dimensions
 *  instead of being stretched to full column width. */
export function classifyBodyImage(img: HTMLImageElement): BodyImageKind {
  // 1. Explicit backend-whitelisted semantic role (`icon` | `avatar` | `badge`)
  //    always renders inline regardless of high-DPI natural dimensions.
  const role = img.dataset.paprImgRole?.trim();
  if (role && SMALL_IMAGE_ROLES.has(role)) {
    return "inline";
  }

  const attrW = parsePositiveAttrDim(img, "width");
  const attrH = parsePositiveAttrDim(img, "height");
  const natW = img.naturalWidth > 0 ? img.naturalWidth : null;
  const natH = img.naturalHeight > 0 ? img.naturalHeight : null;

  // 2. Explicit small HTML `width`/`height` attributes (including CSS-promoted
  //    constraints on a 512x512 high-DPI asset) always render inline.
  if (
    (attrW != null && attrH != null && attrW <= 48 && attrH <= 48) ||
    (attrW != null && attrW <= 36) ||
    (attrH != null && attrH <= 36)
  ) {
    return "inline";
  }

  // Prefer explicit HTML constraints over natural pixel dimensions so high-DPI
  // assets constrained by the page stay inline/small rather than expanding.
  const w = attrW ?? natW;
  const h = attrH ?? natH;

  const className = img.getAttribute("class") ?? "";
  const isInlineHint = INLINE_CLASS_RE.test(className);
  const inTextRun = hasInlineTextSiblings(img);

  // Tiny icons / emoji (<= 48px) or explicitly inline-classed icons.
  if (isInlineHint && (w == null || w <= 180) && (h == null || h <= 64)) {
    return "inline";
  }
  if (w != null && h != null && w <= 48 && h <= 48) {
    return "inline";
  }
  if ((w != null && w <= 36) || (h != null && h <= 36)) {
    return "inline";
  }
  // Inline badges / status pills / small icons inside a paragraph with text.
  if (inTextRun && ((h != null && h <= 64) || (w != null && w <= 160))) {
    return "inline";
  }

  // Standalone small illustrations / badges (not inline with prose, but narrower than a column).
  if (w != null && w <= 320) {
    return "small";
  }
  return "large";
}
