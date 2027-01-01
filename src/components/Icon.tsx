// Rounded stroke icon set — redesigned on a consistent 24×24 grid for a
// smoother, more modern, editorial feel. Geometry follows the Lucide
// convention (round caps/joins, generous corner radii, optically balanced).

const STROKE = 1.75;

export type IconName =
  | "inbox"
  | "circle"
  | "unread"
  | "star"
  | "star-fill"
  | "bookmark"
  | "bookmark-fill"
  | "clock"
  | "tag"
  | "folder"
  | "rss"
  | "search"
  | "plus"
  | "minus"
  | "check"
  | "check-all"
  | "check-square"
  | "sort"
  | "filter"
  | "sparkle"
  | "sparkle-fill"
  | "open"
  | "share"
  | "send"
  | "more"
  | "refresh"
  | "settings"
  | "chevron-down"
  | "chevron-left"
  | "chevron-right"
  | "globe"
  | "focus"
  | "arrow-down"
  | "arrow-up"
  | "arrow-left"
  | "arrow-right"
  | "eye"
  | "eye-off"
  | "trash"
  | "mute"
  | "pin"
  | "x"
  | "command"
  | "copy"
  | "list"
  | "grid"
  | "text"
  | "alert"
  | "papr"
  | "layers"
  | "play"
  | "pause"
  | "skip-back"
  | "skip-fwd"
  | "skip-prev"
  | "skip-next"
  | "volume"
  | "headphones"
  // integrations
  | "box"
  | "book"
  | "book-open"
  | "doc"
  | "info"
  | "flask"
  | "gem"
  | "cubox"
  | "readwise"
  | "instapaper"
  | "outline"
  | "readeck"
  | "zotero"
  | "obsidian"
  | "eagle"
  | "notion"
  | "siyuan"
  | "ankiconnect"
  | "link"
  | "terminal"
  // AI chat
  | "chat"
  | "send-fill"
  // highlights & export
  | "highlighter"
  | "download"
  | "image"
  | "printer"
  // sync providers
  | "freshrss"
  | "miniflux"
  // appearance modes
  | "sun"
  | "moon"
  | "monitor";

interface Props {
  name: IconName;
  size?: number;
  color?: string;
  className?: string;
}

export default function Icon({
  name,
  size = 16,
  color = "currentColor",
  className,
}: Props) {
  // Icons are decorative — every place that renders one also supplies a
  // text label or an aria-label, so hide the SVG from assistive tech.
  const p = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: color,
    strokeWidth: STROKE,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    className,
  };
  const filled = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: color,
    className,
  };

  switch (name) {
    case "inbox":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M22 12h-5l-2 3h-6l-2-3H2" />
          <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
        </svg>
      );
    case "circle":
      return (
        <svg aria-hidden="true" {...p}>
          <circle cx="12" cy="12" r="9" />
        </svg>
      );
    case "unread":
      return (
        <svg aria-hidden="true" {...p}>
          <circle cx="12" cy="12" r="9" />
          <circle cx="12" cy="12" r="3.4" fill={color} stroke="none" />
        </svg>
      );
    case "star":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M11.27 3.16a.82.82 0 0 1 1.46 0l2.3 4.66a.82.82 0 0 0 .62.45l5.14.75a.82.82 0 0 1 .45 1.4l-3.72 3.62a.82.82 0 0 0-.24.73l.88 5.12a.82.82 0 0 1-1.19.86l-4.6-2.42a.82.82 0 0 0-.76 0l-4.6 2.42a.82.82 0 0 1-1.19-.86l.88-5.12a.82.82 0 0 0-.24-.73L2.7 10.42a.82.82 0 0 1 .45-1.4l5.14-.75a.82.82 0 0 0 .62-.45z" />
        </svg>
      );
    case "star-fill":
      return (
        <svg aria-hidden="true" {...filled}>
          <path d="M11.27 3.16a.82.82 0 0 1 1.46 0l2.3 4.66a.82.82 0 0 0 .62.45l5.14.75a.82.82 0 0 1 .45 1.4l-3.72 3.62a.82.82 0 0 0-.24.73l.88 5.12a.82.82 0 0 1-1.19.86l-4.6-2.42a.82.82 0 0 0-.76 0l-4.6 2.42a.82.82 0 0 1-1.19-.86l.88-5.12a.82.82 0 0 0-.24-.73L2.7 10.42a.82.82 0 0 1 .45-1.4l5.14-.75a.82.82 0 0 0 .62-.45z" />
        </svg>
      );
    case "bookmark":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M18 21l-6-4.2L6 21V6a3 3 0 0 1 3-3h6a3 3 0 0 1 3 3z" />
        </svg>
      );
    case "bookmark-fill":
      return (
        <svg aria-hidden="true" {...filled}>
          <path d="M18 21l-6-4.2L6 21V6a3 3 0 0 1 3-3h6a3 3 0 0 1 3 3z" />
        </svg>
      );
    case "clock":
      return (
        <svg aria-hidden="true" {...p}>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3.5 2" />
        </svg>
      );
    case "tag":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M12.59 2.59A2 2 0 0 0 11.17 2H5a3 3 0 0 0-3 3v6.17a2 2 0 0 0 .59 1.42l8.3 8.3a2.4 2.4 0 0 0 3.4 0l6.4-6.4a2.4 2.4 0 0 0 0-3.4z" />
          <circle cx="7.5" cy="7.5" r="1.1" fill={color} stroke="none" />
        </svg>
      );
    case "folder":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M20 20a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-7.5a2 2 0 0 1-1.6-.8l-1-1.4A2 2 0 0 0 8.3 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2z" />
        </svg>
      );
    case "rss":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M4 11a9 9 0 0 1 9 9M4 4a16 16 0 0 1 16 16" />
          <circle cx="5" cy="19" r="1.4" fill={color} stroke="none" />
        </svg>
      );
    case "search":
      return (
        <svg aria-hidden="true" {...p}>
          <circle cx="11" cy="11" r="7.5" />
          <path d="m20 20-4.3-4.3" />
        </svg>
      );
    case "plus":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M12 5v14M5 12h14" />
        </svg>
      );
    case "minus":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M5 12h14" />
        </svg>
      );
    case "check":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M20 6 9 17l-5-5" />
        </svg>
      );
    case "check-all":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M18 6 7 17l-5-5M22 10l-7.5 7.5L13 16" />
        </svg>
      );
    case "check-square":
      return (
        <svg aria-hidden="true" {...p}>
          <rect x="3" y="3" width="18" height="18" rx="3" />
          <path d="m8.5 12.2 2.4 2.4 4.8-5.2" />
        </svg>
      );
    case "sort":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M7 4v16M3.5 7.5 7 4l3.5 3.5M17 20V4M13.5 16.5 17 20l3.5-3.5" />
        </svg>
      );
    case "sparkle":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M11.4 2.6a.65.65 0 0 1 1.2 0l1.55 4.13a2 2 0 0 0 1.17 1.17l4.13 1.55a.65.65 0 0 1 0 1.2l-4.13 1.55a2 2 0 0 0-1.17 1.17l-1.55 4.13a.65.65 0 0 1-1.2 0l-1.55-4.13a2 2 0 0 0-1.17-1.17L4.55 11.6a.65.65 0 0 1 0-1.2l4.13-1.55a2 2 0 0 0 1.17-1.17z" />
          <path d="M19 14v3M20.5 15.5h-3M5 4v3M6.5 5.5h-3" />
        </svg>
      );
    case "sparkle-fill":
      return (
        <svg aria-hidden="true" {...p}>
          <path
            d="M11.4 2.6a.65.65 0 0 1 1.2 0l1.55 4.13a2 2 0 0 0 1.17 1.17l4.13 1.55a.65.65 0 0 1 0 1.2l-4.13 1.55a2 2 0 0 0-1.17 1.17l-1.55 4.13a.65.65 0 0 1-1.2 0l-1.55-4.13a2 2 0 0 0-1.17-1.17L4.55 11.6a.65.65 0 0 1 0-1.2l4.13-1.55a2 2 0 0 0 1.17-1.17z"
            fill={color}
            stroke="none"
          />
          <path d="M19 14v3M20.5 15.5h-3M5 4v3M6.5 5.5h-3" />
        </svg>
      );
    case "open":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M15 3h6v6M21 3l-9 9M18 13v5a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V9a3 3 0 0 1 3-3h5" />
        </svg>
      );
    case "share":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M12 15V3M8.5 6.5 12 3l3.5 3.5M5 13v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5" />
        </svg>
      );
    case "send":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M21.5 2.5 10.5 13.5M21.5 2.5l-7 19-4-8.5-8.5-4z" />
        </svg>
      );
    case "more":
      return (
        <svg aria-hidden="true" {...p}>
          <circle cx="5" cy="12" r="1.3" fill={color} stroke="none" />
          <circle cx="12" cy="12" r="1.3" fill={color} stroke="none" />
          <circle cx="19" cy="12" r="1.3" fill={color} stroke="none" />
        </svg>
      );
    case "refresh":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M3 12a9 9 0 0 1 15.3-6.4L21 8M21 3v5h-5M21 12a9 9 0 0 1-15.3 6.4L3 16M3 21v-5h5" />
        </svg>
      );
    case "settings":
      return (
        <svg aria-hidden="true" {...p}>
          <circle cx="12" cy="12" r="3" />
          <path d="M12.2 2h-.4a2 2 0 0 0-2 2v.2a2 2 0 0 1-1 1.7l-.4.3a2 2 0 0 1-2 0l-.2-.1a2 2 0 0 0-2.7.7l-.2.4a2 2 0 0 0 .7 2.7l.2.1a2 2 0 0 1 1 1.7v.5a2 2 0 0 1-1 1.7l-.2.1a2 2 0 0 0-.7 2.7l.2.4a2 2 0 0 0 2.7.7l.2-.1a2 2 0 0 1 2 0l.4.3a2 2 0 0 1 1 1.7V20a2 2 0 0 0 2 2h.4a2 2 0 0 0 2-2v-.2a2 2 0 0 1 1-1.7l.4-.3a2 2 0 0 1 2 0l.2.1a2 2 0 0 0 2.7-.7l.2-.4a2 2 0 0 0-.7-2.7l-.2-.1a2 2 0 0 1-1-1.7v-.5a2 2 0 0 1 1-1.7l.2-.1a2 2 0 0 0 .7-2.7l-.2-.4a2 2 0 0 0-2.7-.7l-.2.1a2 2 0 0 1-2 0l-.4-.3a2 2 0 0 1-1-1.7V4a2 2 0 0 0-2-2z" />
        </svg>
      );
    case "chevron-down":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      );
    case "chevron-left":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="m15 18-6-6 6-6" />
        </svg>
      );
    case "chevron-right":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="m9 18 6-6-6-6" />
        </svg>
      );
    case "globe":
      return (
        <svg aria-hidden="true" {...p}>
          <circle cx="12" cy="12" r="9" />
          <path d="M3 12h18M12 3a13 13 0 0 1 0 18M12 3a13 13 0 0 0 0 18" />
        </svg>
      );
    case "focus":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2" />
        </svg>
      );
    case "arrow-down":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M12 5v14M19 12l-7 7-7-7" />
        </svg>
      );
    case "arrow-up":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M12 19V5M5 12l7-7 7 7" />
        </svg>
      );
    case "arrow-left":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M19 12H5" />
          <path d="m12 19-7-7 7-7" />
        </svg>
      );
    case "arrow-right":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M5 12h14" />
          <path d="m12 5 7 7-7 7" />
        </svg>
      );
    case "layers":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="m12 2 9 4.5-9 4.5-9-4.5L12 2z" />
          <path d="m3 12 9 4.5 9-4.5" />
          <path d="m3 17.5 9 4.5 9-4.5" />
        </svg>
      );
    case "eye":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M2.5 12a10 10 0 0 1 19 0 10 10 0 0 1-19 0z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      );
    case "eye-off":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M10.7 5.1A10 10 0 0 1 21.5 12a10.2 10.2 0 0 1-1.6 2.6M6.5 7.4A10 10 0 0 0 2.5 12a10 10 0 0 0 13 5.4M9.9 9.9a3 3 0 0 0 4.2 4.2" />
          <path d="m3 3 18 18" />
        </svg>
      );
    case "trash":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M3 6h18M19 6v13a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M10 11v5M14 11v5" />
        </svg>
      );
    case "mute":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M11 5 6 9H3a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h3l5 4z" />
          <path d="m16 9 5 6M21 9l-5 6" />
        </svg>
      );
    case "pin":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M12 17v5M9 10.8a2 2 0 0 1-1.1 1.8l-1.8.9A2 2 0 0 0 5 15.2v.8a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.8a2 2 0 0 0-1.1-1.7l-1.8-.9a2 2 0 0 1-1.1-1.8V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
        </svg>
      );
    case "x":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M18 6 6 18M6 6l12 12" />
        </svg>
      );
    case "command":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3" />
        </svg>
      );
    case "copy":
      return (
        <svg aria-hidden="true" {...p}>
          <rect x="8" y="8" width="13" height="13" rx="2.5" />
          <path d="M4 16a2 2 0 0 1-2-2V5a3 3 0 0 1 3-3h9a2 2 0 0 1 2 2" />
        </svg>
      );
    case "list":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M8 6h13M8 12h13M8 18h13" />
          <circle cx="3.5" cy="6" r="1.1" fill={color} stroke="none" />
          <circle cx="3.5" cy="12" r="1.1" fill={color} stroke="none" />
          <circle cx="3.5" cy="18" r="1.1" fill={color} stroke="none" />
        </svg>
      );
    case "grid":
      return (
        <svg aria-hidden="true" {...p}>
          <rect x="3" y="3" width="7.5" height="7.5" rx="2" />
          <rect x="13.5" y="3" width="7.5" height="7.5" rx="2" />
          <rect x="3" y="13.5" width="7.5" height="7.5" rx="2" />
          <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2" />
        </svg>
      );
    case "text":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M4 7V4h16v3M12 4v16M9 20h6" />
        </svg>
      );
    case "alert":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
          <path d="M12 9v4" />
          <circle cx="12" cy="17" r="0.5" fill={color} stroke="none" />
        </svg>
      );
    case "play":
      return (
        <svg aria-hidden="true" {...filled}>
          <path d="M8 5.14a1 1 0 0 1 1.52-.85l10.5 6.86a1 1 0 0 1 0 1.7L9.52 19.7A1 1 0 0 1 8 18.86z" />
        </svg>
      );
    case "pause":
      return (
        <svg aria-hidden="true" {...filled}>
          <rect x="6" y="5" width="4.2" height="14" rx="1.6" />
          <rect x="13.8" y="5" width="4.2" height="14" rx="1.6" />
        </svg>
      );
    case "skip-back":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M11 5a7 7 0 1 1-6.32 4" />
          <path d="M5 3.5 4.5 9 10 8.5" />
        </svg>
      );
    case "skip-fwd":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M13 5a7 7 0 1 0 6.32 4" />
          <path d="M19 3.5 19.5 9 14 8.5" />
        </svg>
      );
    case "skip-prev":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M6 5v14" />
          <path d="M18 6.5 10 12l8 5.5z" />
        </svg>
      );
    case "skip-next":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M18 5v14" />
          <path d="M6 6.5 14 12l-8 5.5z" />
        </svg>
      );
    case "volume":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M11 5 6 9H3v6h3l5 4V5z" />
          <path d="M15.5 8.5a5 5 0 0 1 0 7" />
          <path d="M18.5 5.5a9 9 0 0 1 0 13" />
        </svg>
      );
    case "headphones":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M4 14v-2a8 8 0 0 1 16 0v2" />
          <rect x="2.5" y="13" width="4.5" height="7" rx="2.2" />
          <rect x="17" y="13" width="4.5" height="7" rx="2.2" />
        </svg>
      );
    case "papr":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M6 3h7l5 5v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" />
          <path d="M13 3v4a1 1 0 0 0 1 1h4" />
          <path d="M8 13.5a3.5 3.5 0 0 1 3.5 3.5M8 11a6 6 0 0 1 6 6" />
          <circle cx="8" cy="17" r="1.1" fill={color} stroke="none" />
        </svg>
      );
    // ── integrations ──
    case "box":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M21 8.2v7.6a2 2 0 0 1-1.05 1.76l-7 3.9a2 2 0 0 1-1.9 0l-7-3.9A2 2 0 0 1 3 15.8V8.2a2 2 0 0 1 1.05-1.76l7-3.9a2 2 0 0 1 1.9 0l7 3.9A2 2 0 0 1 21 8.2z" />
          <path d="m3.4 7.4 8.6 4.8 8.6-4.8M12 21.5v-9.3" />
        </svg>
      );
    case "book":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M4 19.5V5a2 2 0 0 1 2-2h14v16H6a2 2 0 0 0-2 1.5z" />
          <path d="M20 17H6a2 2 0 0 0-2 2.5" />
          <path d="M9 7.5h7" />
        </svg>
      );
    case "book-open":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M12 7.2c-1.5-1.7-3.7-2.6-6-2.6-.7 0-1.4.06-2 .2v13.8c.6-.14 1.3-.2 2-.2 2.3 0 4.5.9 6 2.6 1.5-1.7 3.7-2.6 6-2.6.7 0 1.4.06 2 .2V4.8c-.6-.14-1.3-.2-2-.2-2.3 0-4.5.9-6 2.6z" />
          <path d="M12 7.2V21" />
        </svg>
      );
    case "doc":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
          <path d="M14 3v5h5" />
          <path d="M9 13.5h6M9 17h4" />
        </svg>
      );
    case "info":
      return (
        <svg aria-hidden="true" {...p}>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 11v5" />
          <circle cx="12" cy="8" r="0.6" fill={color} stroke="none" />
        </svg>
      );
    case "flask":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M9.5 3h5M10.5 3v5.3L5.6 17.1A3 3 0 0 0 8.3 21.5h7.4a3 3 0 0 0 2.7-4.4L13.5 8.3V3" />
          <path d="M7.3 14.5h9.4" />
        </svg>
      );
    case "gem":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M7 3.5h10l3.5 5.5L12 20.5 3.5 9z" />
          <path d="M3.5 9h17M9.4 9 12 20.5 14.6 9M7 3.5 9.4 9M17 3.5 14.6 9" />
        </svg>
      );
    case "cubox":
      return (
        <svg aria-hidden="true" {...filled}>
          {/* Cubox isometric faceted cube with signature front-right C cutout */}
          <path d="M12 2.2 20.6 7.1 12 12 3.4 7.1 12 2.2Z" />
          <path d="M3.4 8.7 11.2 13.2v8.6L3.4 17.3V8.7Z" fillOpacity="0.82" />
          <path
            d="M20.6 8.7v3l-4.5 2.6v2.3l4.5-2.6v3.3l-7.8 4.5v-8.6l7.8-4.5Z"
            fillOpacity="0.65"
          />
        </svg>
      );
    case "readwise":
      return (
        <svg aria-hidden="true" {...filled}>
          {/* Readwise symmetrical open-book crest */}
          <path d="M12 6.8C9.8 4.7 6.8 3.9 3 4.2a1 1 0 0 0-.9 1v11.6a1 1 0 0 0 1.1 1c3.4-.3 6.2.5 8.1 2.2V6.8h.7ZM12 6.8c2.2-2.1 5.2-2.9 9-2.6a1 1 0 0 1 .9 1v11.6a1 1 0 0 1-1.1 1c-3.4-.3-6.2.5-8.1 2.2V6.8H12Z" />
          <path d="M12 2.6 13.7 5.2H10.3L12 2.6Z" fillOpacity="0.88" />
          <path
            d="M4.6 8.1c2.1-.1 4.1.4 5.7 1.5v1.6C8.7 10.1 6.7 9.6 4.6 9.7V8.1Zm0 3.4c2.1-.1 4.1.4 5.7 1.5v1.6c-1.6-1.1-3.6-1.6-5.7-1.5v-1.6Zm14.8-3.4c-2.1-.1-4.1.4-5.7 1.5v1.6c1.6-1.1 3.6-1.6 5.7-1.5V8.1Zm0 3.4c-2.1-.1-4.1.4-5.7 1.5v1.6c1.6-1.1 3.6-1.6 5.7-1.5v-1.6Z"
            fillOpacity="0.32"
          />
        </svg>
      );
    case "instapaper":
      return (
        <svg aria-hidden="true" {...filled}>
          {/* Instapaper classic serif capital I */}
          <path d="M6.2 3.2h11.6v2.1h-1.6c-1.2 0-1.8.6-1.8 1.8v9.8c0 1.2.6 1.8 1.8 1.8h1.6v2.1H6.2v-2.1h1.6c1.2 0 1.8-.6 1.8-1.8V7.1c0-1.2-.6-1.8-1.8-1.8H6.2V3.2Z" />
        </svg>
      );
    case "outline":
      return (
        <svg aria-hidden="true" {...filled}>
          {/* Outline geometric split-bar & D-semicircle mark */}
          <rect x="3.5" y="3.5" width="7.1" height="17" rx="1.8" />
          <path
            d="M12.6 3.5h.4a8.5 8.5 0 0 1 0 17h-.4V3.5Z"
            fillOpacity="0.82"
          />
        </svg>
      );
    case "readeck":
      return (
        <svg aria-hidden="true" {...filled}>
          {/* Readeck layered bookmark-deck mark */}
          <path
            d="M8.5 2.5h9.2a2 2 0 0 1 2 2v13.8l-2.3-1.4V5.2a.8.8 0 0 0-.8-.8H8.5V2.5Z"
            fillOpacity="0.6"
          />
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M6.3 5.5h9.4a1.8 1.8 0 0 1 1.8 1.8v14.2L11 17.7l-6.5 3.8V7.3a1.8 1.8 0 0 1 1.8-1.8Zm1.7 3.8a.9.9 0 0 0 0 1.8h6a.9.9 0 0 0 0-1.8H8Zm0 3.3a.9.9 0 0 0 0 1.8h3.8a.9.9 0 0 0 0-1.8H8Z"
          />
        </svg>
      );
    case "zotero":
      return (
        <svg aria-hidden="true" {...filled}>
          {/* Zotero classic bold serif capital Z */}
          <path d="M4.5 3.5h15.2v2.5L9.5 17.8h6.9c1.2 0 1.7-.4 2-1.6l.3-1.1h1.7l-.4 5.4H4.2V18l10.2-11.8H7.7c-1.2 0-1.7.4-2 1.6l-.3 1.1H3.7l.8-5.4Z" />
        </svg>
      );
    case "obsidian":
      return (
        <svg aria-hidden="true" {...filled}>
          {/* Obsidian asymmetric faceted crystal mark */}
          <path d="M13.8 1.8 6 6.5l5.7 4 2.1-8.7Z" fillOpacity="0.82" />
          <path d="M14.9 2.3 13 10.9l6.9-1.4L14.9 2.3Z" fillOpacity="0.95" />
          <path d="M5.3 7.4 3.8 14.9l5.7 7.3 1.9-10.7L5.3 7.4Z" />
          <path
            d="M12.7 11.9 10.9 22.2l8-4.3 1.1-7.5-7.3 1.5Z"
            fillOpacity="0.88"
          />
        </svg>
      );
    case "eagle":
      return (
        <svg aria-hidden="true" {...filled}>
          {/* Eagle sleek geometric soaring eagle head & wing silhouette */}
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M21.4 9.7c-.8-.9-2.2-1.3-3.6-1.1-.8-2.6-3.4-4.7-6.8-5-3.2-.3-6.3.9-8.5 3.2 2.4-.5 4.9-.3 6.9.7-2.8.5-5.3 2.1-6.9 4.5 2.4-.7 4.9-.6 7.1.3-2.5.9-4.5 2.8-5.6 5.2 2.3-.9 4.8-1 7.1-.2-.9 1.1-2 2.1-3.3 2.9 4.4-.2 8.2-2.6 10-6.2.8-1.5 1.1-2.5 1.7-3.1.5-.5 1.2-.8 1.9-.9.6-.1 1-.6.6-1.2l-.6.9ZM14.5 9.1a1.1 1.1 0 1 1 0-2.2 1.1 1.1 0 0 1 0 2.2Z"
          />
        </svg>
      );
    case "notion":
      return (
        <svg aria-hidden="true" {...filled}>
          {/* Official Notion 3D tilted cube-page with serif N */}
          <path d="M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z" />
        </svg>
      );
    case "siyuan":
      return (
        <svg aria-hidden="true" {...filled}>
          {/* SiYuan (思源笔记) geometric origami folded ribbon mark */}
          <path d="M2.2 10.5 8.2 4.4v9.2l-6 6v-9.1Z" />
          <path d="M8.2 4.4 12 8.2v9.2l-3.8-3.8V4.4Z" fillOpacity="0.76" />
          <path d="M12 8.2 15.8 4.4v9.2L12 17.4V8.2Z" />
          <path d="M15.8 4.4 21.8 10.5v9.1l-6-6V4.4Z" fillOpacity="0.76" />
        </svg>
      );
    case "ankiconnect":
      return (
        <svg aria-hidden="true" {...filled}>
          {/* Anki signature slightly tilted rounded 5-pointed star */}
          <path
            d="M11.1 2.7a1.1 1.1 0 0 1 2 0l2.2 4.9a1.1 1.1 0 0 0 .9.6l5.3.6a1.1 1.1 0 0 1 .6 1.9l-4 3.6a1.1 1.1 0 0 0-.3 1l1 5.2a1.1 1.1 0 0 1-1.6 1.2l-4.7-2.6a1.1 1.1 0 0 0-1 0l-4.7 2.6a1.1 1.1 0 0 1-1.6-1.2l1-5.2a1.1 1.1 0 0 0-.3-1l-4-3.6a1.1 1.1 0 0 1 .6-1.9l5.3-.6a1.1 1.1 0 0 0 .9-.6l2.4-4.9Z"
            transform="rotate(-10 12 12)"
          />
        </svg>
      );
    case "link":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M10.2 13.8a4 4 0 0 0 5.6.4l3-3a4 4 0 0 0-5.6-5.7l-1.6 1.6" />
          <path d="M13.8 10.2a4 4 0 0 0-5.6-.4l-3 3a4 4 0 0 0 5.6 5.7l1.6-1.6" />
        </svg>
      );
    case "terminal":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="m4.5 17 6-5-6-5" />
          <path d="M12.5 19h7" />
        </svg>
      );
    // ── AI chat ──
    case "chat":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M21 12a8 8 0 0 1-8 8H5.5a2.5 2.5 0 0 1-2.4-1.8L2.6 15A8 8 0 1 1 21 12z" />
          <path d="M8.5 11h7M8.5 14.5h4" />
        </svg>
      );
    case "send-fill":
      return (
        <svg aria-hidden="true" {...filled}>
          <path d="M21.5 2.5 10.5 13.5M21.5 2.5l-7 19-4-8.5-8.5-4z" />
        </svg>
      );
    // ── highlights ──
    case "highlighter":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="m9 11-6 6v3h9l3-3" />
          <path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4" />
        </svg>
      );
    case "download":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M12 3v12" />
          <path d="m7 10 5 5 5-5" />
          <path d="M4 19h16" />
        </svg>
      );
    case "image":
      return (
        <svg aria-hidden="true" {...p}>
          <rect x="3" y="4" width="18" height="16" rx="2.5" />
          <circle cx="8.5" cy="9.5" r="1.5" />
          <path d="m21 15-4.5-4.5a1.5 1.5 0 0 0-2.1 0L6 19" />
        </svg>
      );
    case "printer":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M6 9V4h12v5" />
          <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
          <rect x="6" y="14" width="12" height="7" rx="1" />
        </svg>
      );
    case "filter":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M3.5 5h17l-6.6 7.8v5.4l-3.8 1.8v-7.2L3.5 5Z" />
        </svg>
      );
    // ── sync providers ──
    // FreshRSS: official concentric rings with bright top-right RSS quarter arcs
    // and solid center dot, optically inset for App Store squircle padding.
    case "freshrss":
      return (
        <svg aria-hidden="true" {...p}>
          <circle cx="12" cy="12" r="2.4" fill="currentColor" stroke="none" />
          <circle
            cx="12"
            cy="12"
            r="5.4"
            stroke="currentColor"
            strokeWidth="2.1"
            opacity="0.34"
          />
          <circle
            cx="12"
            cy="12"
            r="8.8"
            stroke="currentColor"
            strokeWidth="2.1"
            opacity="0.34"
          />
          <path
            d="M12 6.6A5.4 5.4 0 0 1 17.4 12"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="butt"
          />
          <path
            d="M12 3.2A8.8 8.8 0 0 1 20.8 12"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="butt"
          />
        </svg>
      );
    // Miniflux: crisp geometric monogram M for Sync card consistency.
    case "miniflux":
      return (
        <svg aria-hidden="true" {...filled}>
          <path d="M3.5 19.5v-15h3.2l5.3 8.1 5.3-8.1h3.2v15h-3.1V10l-4.5 6.8h-1.8L6.6 10v9.5H3.5Z" />
        </svg>
      );
    // ── appearance modes ──
    case "sun":
      return (
        <svg aria-hidden="true" {...p}>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2.5v2.2M12 19.3v2.2M4.93 4.93l1.56 1.56M17.51 17.51l1.56 1.56M2.5 12h2.2M19.3 12h2.2M4.93 19.07l1.56-1.56M17.51 6.49l1.56-1.56" />
        </svg>
      );
    case "moon":
      return (
        <svg aria-hidden="true" {...p}>
          <path d="M20.2 14.6A8.5 8.5 0 0 1 9.4 3.8a8.5 8.5 0 1 0 10.8 10.8Z" />
        </svg>
      );
    case "monitor":
      return (
        <svg aria-hidden="true" {...p}>
          <rect x="3" y="4" width="18" height="12" rx="2" />
          <path d="M8.5 20h7M12 16v4" />
        </svg>
      );
    default:
      return null;
  }
}
