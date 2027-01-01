export type PlatformLogoId =
  "x" | "xiaohongshu" | "kuaishou" | "rsshub" | "youtube";

/** Vector SVG brand marks for the Parsers & Platform Auth cards in Settings. */
export default function PlatformLogo({
  platform,
  size = 18,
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
          <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
        </svg>
      );
    case "xiaohongshu":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M4.5 5.5A2.5 2.5 0 0 1 7 3h10.5a2 2 0 0 1 2 2v13.5a2.5 2.5 0 0 1-2.5 2.5H7a2.5 2.5 0 0 1-2.5-2.5V5.5Z"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinejoin="round"
          />
          <path
            d="M8.5 3v18"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
          <path
            d="M12.2 8.2h4.2M12.2 12h4.2M12.2 15.8h2.6"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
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
          <circle cx="8" cy="7.2" r="3.4" />
          <circle cx="14.6" cy="7.8" r="2.7" />
          <rect x="4" y="11.2" width="12.2" height="8.6" rx="2.4" />
          <path d="M17.2 13.6 21 11.4a.8.8 0 0 1 1.2.7v6.8a.8.8 0 0 1-1.2.7l-3.8-2.2v-3.8Z" />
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
          <circle cx="6.2" cy="17.8" r="2.3" fill="currentColor" />
          <path
            d="M4.2 10.6a9.2 9.2 0 0 1 9.2 9.2"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
          <path
            d="M4.2 4.6a15.2 15.2 0 0 1 15.2 15.2"
            stroke="currentColor"
            strokeWidth="2.4"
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
          <path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z" />
        </svg>
      );
  }
}
