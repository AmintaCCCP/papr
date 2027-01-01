export type PlatformLogoId =
  "x" | "xiaohongshu" | "kuaishou" | "rsshub" | "youtube";

/** Vector SVG brand marks for the Parsers & Platform Auth cards in Settings.
 *  All marks are optically normalized on a 24×24 grid to share uniform visual
 *  weight and padding inside the 40×40 App Store-style squircle tile. */
export default function PlatformLogo({
  platform,
  size = 22,
}: {
  platform: PlatformLogoId;
  size?: number;
}) {
  switch (platform) {
    case "x":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="currentColor"
          aria-hidden="true"
        >
          <path d="M17.85 3h3.02l-6.6 7.54L22 21h-6.08l-4.76-6.23L5.72 21H2.7l7.06-8.07L2.35 3h6.23l4.3 5.69L17.85 3Zm-1.06 16.17h1.67L7.66 4.71H5.87l10.92 14.46Z" />
        </svg>
      );
    case "xiaohongshu":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="currentColor"
          aria-hidden="true"
        >
          {/* Bold solid Xiaohongshu note-book emblem with clean negative-space spine & lines */}
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M6.2 2.8h11.6a2.4 2.4 0 0 1 2.4 2.4v13.6a2.4 2.4 0 0 1-2.4 2.4H6.2a2.4 2.4 0 0 1-2.4-2.4V5.2a2.4 2.4 0 0 1 2.4-2.4Zm1.9 2.1a.9.9 0 0 0-.9.9v12.4a.9.9 0 1 0 1.8 0V5.8a.9.9 0 0 0-.9-.9Zm3.6 2.8a.95.95 0 0 0 0 1.9h4.8a.95.95 0 1 0 0-1.9h-4.8Zm0 3.6a.95.95 0 0 0 0 1.9h4.8a.95.95 0 1 0 0-1.9h-4.8Zm0 3.6a.95.95 0 0 0 0 1.9h3.1a.95.95 0 1 0 0-1.9h-3.1Z"
          />
        </svg>
      );
    case "kuaishou":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="currentColor"
          aria-hidden="true"
        >
          {/* Kuaishou signature dual-reel movie camera mark */}
          <circle cx="7.4" cy="6.8" r="3.6" />
          <circle cx="14.4" cy="7.4" r="2.9" />
          <rect x="2.6" y="10.9" width="13.4" height="9.3" rx="2.6" />
          <path d="M16.9 13.5 21.1 11a.95.95 0 0 1 1.4.82v7.46a.95.95 0 0 1-1.4.82l-4.2-2.5v-4.1Z" />
        </svg>
      );
    case "rsshub":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
        >
          <circle cx="6.2" cy="17.8" r="2.5" fill="currentColor" />
          <path
            d="M4.2 10.6a9.2 9.2 0 0 1 9.2 9.2"
            stroke="currentColor"
            strokeWidth="2.6"
            strokeLinecap="round"
          />
          <path
            d="M4.2 4.4a15.4 15.4 0 0 1 15.4 15.4"
            stroke="currentColor"
            strokeWidth="2.6"
            strokeLinecap="round"
          />
        </svg>
      );
    case "youtube":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="currentColor"
          aria-hidden="true"
        >
          {/* Crisp YouTube play mark inside the red App Store squircle tile */}
          <path d="M8.6 6.45c0-1.08 1.18-1.75 2.1-1.18l8.85 5.55a1.39 1.39 0 0 1 0 2.36l-8.85 5.55c-.92.57-2.1-.1-2.1-1.18V6.45Z" />
        </svg>
      );
  }
}
