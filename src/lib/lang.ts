// BCP 47 language tag normalization for WCAG 2.2 SC 3.1.1 / SC 3.1.2.
//
// Maps Papr's internal translation/UI language codes (e.g. "zh", "zh_CN",
// "zh-Hans", "ja", "en") to valid BCP 47 tags suitable for HTML `lang`
// attributes so screen readers select the matching speech synthesizer voice.

const SAFE_BCP47_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;

/**
 * Normalize a Papr language code into a valid BCP 47 `lang` attribute value,
 * or `undefined` if empty / invalid.
 */
export function normalizeBcp47Lang(
  raw: string | null | undefined,
): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/_/g, "-");
  if (!cleaned) return undefined;
  const lower = cleaned.toLowerCase();

  if (lower === "zh" || lower === "zh-cn" || lower === "zh-hans") {
    return "zh-CN";
  }
  if (lower === "zh-tw" || lower === "zh-hant") {
    return "zh-TW";
  }
  if (lower === "zh-hk") {
    return "zh-HK";
  }
  if (lower === "ja" || lower === "ja-jp") {
    return "ja";
  }
  if (lower === "en" || lower === "en-us" || lower === "en-gb") {
    return lower === "en" ? "en" : `en-${lower.slice(3).toUpperCase()}`;
  }

  if (!SAFE_BCP47_RE.test(cleaned)) return undefined;

  // Canonicalize subtag casing: primary lowercase, 4-char script Titlecase,
  // 2-char region UPPERCASE.
  const parts = cleaned.split("-");
  return parts
    .map((part, idx) => {
      if (idx === 0) return part.toLowerCase();
      if (part.length === 4 && /^[a-zA-Z]{4}$/.test(part)) {
        return part[0].toUpperCase() + part.slice(1).toLowerCase();
      }
      if (part.length === 2 && /^[a-zA-Z]{2}$/.test(part)) {
        return part.toUpperCase();
      }
      return part.toLowerCase();
    })
    .join("-");
}
