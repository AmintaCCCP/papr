// Highlight palette (feature F7). The backend stores a colour *key* per
// highlight; the UI resolves it here to a translucent background tint that
// reads as a marker stripe over body text in both light and dark themes.
//
// Distinct from the tag palette (`tagColors.ts`): tags are saturated dots,
// highlights are soft highlighter washes laid behind text.

export interface HighlightColor {
  key: string;
  /** Background wash applied to the <mark>. */
  bg: string;
  /** A stronger swatch colour for the toolbar/picker buttons. */
  swatch: string;
}

export const HIGHLIGHT_COLORS: HighlightColor[] = [
  {
    key: "yellow",
    bg: "var(--hl-yellow-bg)",
    swatch: "oklch(0.85 0.16 95)",
  },
  {
    key: "green",
    bg: "var(--hl-green-bg)",
    swatch: "oklch(0.82 0.15 150)",
  },
  {
    key: "blue",
    bg: "var(--hl-blue-bg)",
    swatch: "oklch(0.80 0.12 240)",
  },
  {
    key: "pink",
    bg: "var(--hl-pink-bg)",
    swatch: "oklch(0.82 0.14 350)",
  },
  {
    key: "purple",
    bg: "var(--hl-purple-bg)",
    swatch: "oklch(0.80 0.14 305)",
  },
];

/** Normalize a stored highlight colour key, falling back to `"yellow"`. */
export function highlightColorKey(key: string): string {
  return (HIGHLIGHT_COLORS.find((c) => c.key === key) ?? HIGHLIGHT_COLORS[0])
    .key;
}

/** Resolve a stored highlight colour key to its CSS variable background wash. */
export function highlightBg(key: string): string {
  return (HIGHLIGHT_COLORS.find((c) => c.key === key) ?? HIGHLIGHT_COLORS[0])
    .bg;
}
