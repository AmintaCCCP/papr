import { useQuery } from "@tanstack/react-query";
import * as api from "../api";
import { sanitizeCustomFont } from "../store";

interface LocalFontData {
  family?: string;
}

declare global {
  interface Window {
    queryLocalFonts?: () => Promise<LocalFontData[]>;
  }
}

/** Deduplicate and sort font family names returned by the backend or browser
 *  Local Font Access API fallback. */
export function normalizeLocalFontList(raw: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const cleaned = sanitizeCustomFont(item);
    if (!cleaned || cleaned.startsWith(".") || cleaned.startsWith("@")) {
      continue;
    }
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out.sort(
    (a, b) =>
      a.toLowerCase().localeCompare(b.toLowerCase()) || a.localeCompare(b),
  );
}

async function fetchSystemFonts(): Promise<{
  fonts: string[];
  available: boolean;
}> {
  try {
    const fonts = await api.listSystemFonts();
    if (Array.isArray(fonts) && fonts.length > 0) {
      return { fonts: normalizeLocalFontList(fonts), available: true };
    }
  } catch {
    // Non-Tauri browser preview or unavailable backend command — fall through.
  }

  if (
    typeof window !== "undefined" &&
    typeof window.queryLocalFonts === "function"
  ) {
    try {
      const browserFonts = await window.queryLocalFonts();
      const names = browserFonts
        .map((f) => (typeof f?.family === "string" ? f.family : ""))
        .filter(Boolean);
      const normalized = normalizeLocalFontList(names);
      if (normalized.length > 0) {
        return { fonts: normalized, available: true };
      }
    } catch {
      // Permission denied or unsupported — degrade gracefully to manual input.
    }
  }

  return { fonts: [], available: false };
}

/** Enumerate locally installed system fonts for the desktop custom font picker.
 *  Cached for the session so opening the `Aa` popover or Settings doesn't
 *  re-scan font directories repeatedly. */
export function useSystemFonts(enabled = true) {
  const query = useQuery({
    queryKey: ["systemFonts"],
    queryFn: fetchSystemFonts,
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    retry: false,
  });

  return {
    fonts: query.data?.fonts ?? [],
    available: query.data?.available ?? false,
    isLoading: enabled && query.isPending,
  };
}
