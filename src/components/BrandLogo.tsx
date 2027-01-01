import { useId } from "react";
import type { BuiltinKey } from "../lib/integrations";
import type { PlatformLogoId } from "./PlatformLogo";

export type BrandLogoId = PlatformLogoId | BuiltinKey | "freshrss" | "miniflux";

/**
 * Full-color, solid-filled App Store style squircle app icons (36×36 grid)
 * for all third-party services across Parsers, Built-in Integrations, and Sync.
 *
 * Every icon renders its own official brand background/gradient and multi-tone
 * solid vector artwork so it is immediately recognizable in both Light and Dark
 * themes. Outer rounding and adaptive inner rim are applied by `.s-service .logo`.
 */
export default function BrandLogo({
  brand,
  size = 34,
}: {
  brand: BrandLogoId;
  size?: number;
}) {
  const uid = useId().replace(/:/g, "");
  const grad = (name: string) => `brand-${brand}-${name}-${uid}`;

  switch (brand) {
    // ── Parsers ──
    case "x": {
      const bg = grad("bg");
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          data-brand="x"
        >
          <defs>
            <linearGradient
              id={bg}
              x1="0"
              y1="0"
              x2="0"
              y2="36"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#1F2227" />
              <stop offset="100%" stopColor="#060709" />
            </linearGradient>
          </defs>
          <rect width="36" height="36" fill={`url(#${bg})`} />
          <path
            d="M23.7 8.5h3.22l-7.04 8.05L28.15 27.5h-6.48l-5.08-6.64-5.81 6.64H7.56l7.53-8.6L7.15 8.5h6.64l4.59 6.07L23.7 8.5Zm-1.13 17.07h1.78L12.83 10.33h-1.91l11.65 15.24Z"
            fill="#FFFFFF"
          />
        </svg>
      );
    }

    case "xiaohongshu": {
      const bg = grad("bg");
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          data-brand="xiaohongshu"
        >
          <defs>
            <linearGradient
              id={bg}
              x1="0"
              y1="0"
              x2="0"
              y2="36"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#FF3352" />
              <stop offset="100%" stopColor="#E61634" />
            </linearGradient>
          </defs>
          <rect width="36" height="36" fill={`url(#${bg})`} />
          <text
            x="18"
            y="21.4"
            textAnchor="middle"
            fill="#FFFFFF"
            fontSize="9.6"
            fontWeight="900"
            letterSpacing="-0.5"
            fontFamily="'PingFang SC', 'Hiragino Sans GB', 'Noto Sans CJK SC', 'Microsoft YaHei', sans-serif"
          >
            小红书
          </text>
        </svg>
      );
    }

    case "kuaishou": {
      const bg = grad("bg");
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          data-brand="kuaishou"
        >
          <defs>
            <linearGradient
              id={bg}
              x1="0"
              y1="0"
              x2="0"
              y2="36"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#FF6114" />
              <stop offset="100%" stopColor="#FF3900" />
            </linearGradient>
          </defs>
          <rect width="36" height="36" fill={`url(#${bg})`} />
          {/* Dual film reels */}
          <circle cx="12.6" cy="12.8" r="4.1" fill="#FFFFFF" />
          <circle cx="12.6" cy="12.8" r="1.45" fill="#FF4806" />
          <circle cx="20.2" cy="13.5" r="3.3" fill="#FFFFFF" />
          <circle cx="20.2" cy="13.5" r="1.15" fill="#FF4806" />
          {/* Camera body */}
          <rect
            x="7.4"
            y="17.2"
            width="15.2"
            height="10.4"
            rx="3"
            fill="#FFFFFF"
          />
          {/* Side lens */}
          <path
            d="M23.5 19.9 28 17.25a1.1 1.1 0 0 1 1.65.95v8.4a1.1 1.1 0 0 1-1.65.95l-4.5-2.65v-5Z"
            fill="#FFE3D6"
          />
        </svg>
      );
    }

    case "rsshub": {
      const bg = grad("bg");
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          data-brand="rsshub"
        >
          <defs>
            <linearGradient
              id={bg}
              x1="0"
              y1="0"
              x2="0"
              y2="36"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#FF7528" />
              <stop offset="100%" stopColor="#EA4318" />
            </linearGradient>
          </defs>
          <rect width="36" height="36" fill={`url(#${bg})`} />
          {/* Solid filled RSS dot + annular quarter-ring paths (no stroke lines) */}
          <circle cx="11.4" cy="24.6" r="2.8" fill="#FFFFFF" />
          <path
            d="M8.8 15.6a11.6 11.6 0 0 1 11.6 11.6h-3.15A8.45 8.45 0 0 0 8.8 18.75V15.6Z"
            fill="#FFFFFF"
          />
          <path
            d="M8.8 9a18.2 18.2 0 0 1 18.2 18.2h-3.2A15 15 0 0 0 8.8 12.2V9Z"
            fill="#FFE7DA"
          />
        </svg>
      );
    }

    case "youtube": {
      const bg = grad("bg");
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          data-brand="youtube"
        >
          <defs>
            <linearGradient
              id={bg}
              x1="0"
              y1="0"
              x2="0"
              y2="36"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#FF1F1F" />
              <stop offset="100%" stopColor="#D60000" />
            </linearGradient>
          </defs>
          <rect width="36" height="36" fill={`url(#${bg})`} />
          <path
            d="M14.1 11.65c0-1.18 1.28-1.91 2.3-1.3l10.1 6.35a1.52 1.52 0 0 1 0 2.6l-10.1 6.35c-1.02.61-2.3-.12-2.3-1.3v-12.7Z"
            fill="#FFFFFF"
          />
        </svg>
      );
    }

    // ── Built-in Integrations ──
    case "cubox": {
      const bg = grad("bg");
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          data-brand="cubox"
        >
          <defs>
            <linearGradient
              id={bg}
              x1="0"
              y1="0"
              x2="0"
              y2="36"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#4B95FF" />
              <stop offset="100%" stopColor="#2563EB" />
            </linearGradient>
          </defs>
          <rect width="36" height="36" fill={`url(#${bg})`} />
          {/* 3-tone isometric faceted cube with signature C-notch */}
          <path d="M18 7.4 27.4 12.8 18 18.2 8.6 12.8 18 7.4Z" fill="#FFFFFF" />
          <path d="M8.6 14.3 17.2 19.3v9.3L8.6 23.6v-9.3Z" fill="#DBEAFE" />
          <path
            d="M27.4 14.3v3.3l-4.9 2.8v2.5l4.9-2.8v3.5l-8.6 5v-9.3l8.6-5Z"
            fill="#93C5FD"
          />
        </svg>
      );
    }

    case "readwise": {
      const bg = grad("bg");
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          data-brand="readwise"
        >
          <defs>
            <linearGradient
              id={bg}
              x1="0"
              y1="0"
              x2="0"
              y2="36"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#FDE047" />
              <stop offset="100%" stopColor="#F5B800" />
            </linearGradient>
          </defs>
          <rect width="36" height="36" fill={`url(#${bg})`} />
          {/* Bold charcoal Readwise open-book crest on signature yellow tile */}
          <path
            d="M18 13.1c-2.4-2.2-5.6-3.1-9.6-2.8a1.1 1.1 0 0 0-1 1.1v12.4a1.1 1.1 0 0 0 1.2 1.1c3.6-.3 6.6.5 8.6 2.3V13.1h.8Zm0 0c2.4-2.2 5.6-3.1 9.6-2.8a1.1 1.1 0 0 1 1 1.1v12.4a1.1 1.1 0 0 1-1.2 1.1c-3.6-.3-6.6.5-8.6 2.3V13.1H18Z"
            fill="#18181B"
          />
          <path d="M18 8.3 20.1 11.4h-4.2L18 8.3Z" fill="#18181B" />
          <path
            d="M10.2 14.5c2.2-.1 4.2.4 5.8 1.5v1.7c-1.6-1.1-3.6-1.6-5.8-1.5v-1.7Zm0 3.7c2.2-.1 4.2.4 5.8 1.5v1.7c-1.6-1.1-3.6-1.6-5.8-1.5v-1.7Zm15.6-3.7c-2.2-.1-4.2.4-5.8 1.5v1.7c1.6-1.1 3.6-1.6 5.8-1.5v-1.7Zm0 3.7c-2.2-.1-4.2.4-5.8 1.5v1.7c1.6-1.1 3.6-1.6 5.8-1.5v-1.7Z"
            fill="#FDE047"
          />
        </svg>
      );
    }

    case "instapaper": {
      const bg = grad("bg");
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          data-brand="instapaper"
        >
          <defs>
            <linearGradient
              id={bg}
              x1="0"
              y1="0"
              x2="0"
              y2="36"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#FFFFFF" />
              <stop offset="100%" stopColor="#F1F2F4" />
            </linearGradient>
          </defs>
          <rect width="36" height="36" fill={`url(#${bg})`} />
          {/* Classic Instapaper black serif capital I on clean white tile */}
          <path
            d="M11.6 8.2h12.8v2.3h-1.8c-1.35 0-2 .65-2 2v11c0 1.35.65 2 2 2h1.8v2.3H11.6v-2.3h1.8c1.35 0 2-.65 2-2v-11c0-1.35-.65-2-2-2h-1.8V8.2Z"
            fill="#111827"
          />
        </svg>
      );
    }

    case "outline": {
      const bg = grad("bg");
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          data-brand="outline"
        >
          <defs>
            <linearGradient
              id={bg}
              x1="0"
              y1="0"
              x2="0"
              y2="36"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#3B82F6" />
              <stop offset="100%" stopColor="#1D4ED8" />
            </linearGradient>
          </defs>
          <rect width="36" height="36" fill={`url(#${bg})`} />
          <rect
            x="8.8"
            y="8.6"
            width="7.8"
            height="18.8"
            rx="2.2"
            fill="#FFFFFF"
          />
          <path d="M18.6 8.6h.5a9.4 9.4 0 0 1 0 18.8h-.5V8.6Z" fill="#BFDBFE" />
        </svg>
      );
    }

    case "readeck": {
      const bg = grad("bg");
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          data-brand="readeck"
        >
          <defs>
            <linearGradient
              id={bg}
              x1="0"
              y1="0"
              x2="0"
              y2="36"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#2EB872" />
              <stop offset="100%" stopColor="#18794E" />
            </linearGradient>
          </defs>
          <rect width="36" height="36" fill={`url(#${bg})`} />
          {/* Layered deck card + crisp bookmark */}
          <path
            d="M14.2 7.8h10a2.2 2.2 0 0 1 2.2 2.2v14.8l-2.6-1.5V10.8a.9.9 0 0 0-.9-.9h-8.7V7.8Z"
            fill="#A7F3D0"
          />
          <path
            d="M11.6 11h10.4a2 2 0 0 1 2 2v15.4l-7.2-4.1-7.2 4.1V13a2 2 0 0 1 2-2Z"
            fill="#FFFFFF"
          />
          <rect
            x="13.4"
            y="15.1"
            width="6.8"
            height="2"
            rx="1"
            fill="#18794E"
          />
          <rect
            x="13.4"
            y="18.7"
            width="4.5"
            height="2"
            rx="1"
            fill="#2EB872"
          />
        </svg>
      );
    }

    case "zotero": {
      const bg = grad("bg");
      const fg = grad("fg");
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          data-brand="zotero"
        >
          <defs>
            <linearGradient
              id={bg}
              x1="0"
              y1="0"
              x2="0"
              y2="36"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#FFFFFF" />
              <stop offset="100%" stopColor="#F2F3F5" />
            </linearGradient>
            <linearGradient
              id={fg}
              x1="10"
              y1="8"
              x2="26"
              y2="28"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#DF293B" />
              <stop offset="100%" stopColor="#B31B29" />
            </linearGradient>
          </defs>
          <rect width="36" height="36" fill={`url(#${bg})`} />
          {/* Official Zotero red serif Z on clean white tile */}
          <path
            d="M9.6 8.4h16.8v2.8L15.1 24.4h7.6c1.3 0 1.9-.45 2.2-1.8l.35-1.2h1.9l-.45 6H9.2v-2.8l11.3-13.1h-7.4c-1.3 0-1.9.45-2.2 1.8l-.35 1.2h-1.9l.95-6.1Z"
            fill={`url(#${fg})`}
          />
        </svg>
      );
    }

    case "obsidian": {
      const bg = grad("bg");
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          data-brand="obsidian"
        >
          <defs>
            <linearGradient
              id={bg}
              x1="0"
              y1="0"
              x2="36"
              y2="36"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#2E1E54" />
              <stop offset="100%" stopColor="#140D26" />
            </linearGradient>
          </defs>
          <rect width="36" height="36" fill={`url(#${bg})`} />
          {/* Multi-faceted Obsidian amethyst gem */}
          <path d="M20.2 6.6 11.4 11.9l6.5 4.6 2.3-9.9Z" fill="#DDD6FE" />
          <path d="M21.2 7.1 19 16.9l7.8-1.6-5.6-8.2Z" fill="#A855F7" />
          <path d="M10.7 12.8 9 21.3l6.5 8.1 2.1-12-6.9-4.6Z" fill="#7C3AED" />
          <path
            d="M18.8 17.8 16.8 29.4l9-4.9 1.2-8.4-8.2 1.7Z"
            fill="#9333EA"
          />
          <path d="M18.8 17.8 17.6 17.4l-2.1 12 1.3 0 2-11.6Z" fill="#C4B5FD" />
        </svg>
      );
    }

    case "notion": {
      const bg = grad("bg");
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          data-brand="notion"
        >
          <defs>
            <linearGradient
              id={bg}
              x1="0"
              y1="0"
              x2="0"
              y2="36"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#FFFFFF" />
              <stop offset="100%" stopColor="#F6F5F1" />
            </linearGradient>
          </defs>
          <rect width="36" height="36" fill={`url(#${bg})`} />
          {/* Official Notion black 3D tilted cube-page with serif N on white tile */}
          <g transform="translate(6.6 6.2) scale(0.95)">
            <path
              d="M4.459 4.208c.746.606 1.026.56 2.428.466l13.215-.793c.28 0 .047-.28-.046-.326L17.86 1.968c-.42-.326-.981-.7-2.055-.607L3.01 2.295c-.466.046-.56.28-.374.466zm.793 3.08v13.904c0 .747.373 1.027 1.214.98l14.523-.84c.841-.046.935-.56.935-1.167V6.354c0-.606-.233-.933-.748-.887l-15.177.887c-.56.047-.747.327-.747.933zm14.337.745c.093.42 0 .84-.42.888l-.7.14v10.264c-.608.327-1.168.514-1.635.514-.748 0-.935-.234-1.495-.933l-4.577-7.186v6.952L12.21 19s0 .84-1.168.84l-3.222.186c-.093-.186 0-.653.327-.746l.84-.233V9.854L7.822 9.76c-.094-.42.14-1.026.793-1.073l3.456-.233 4.764 7.279v-6.44l-1.215-.139c-.093-.514.28-.887.747-.933zM1.936 1.035l13.31-.98c1.634-.14 2.055-.047 3.082.7l4.249 2.986c.7.513.934.653.934 1.213v16.378c0 1.026-.373 1.634-1.68 1.726l-15.458.934c-.98.047-1.448-.093-1.962-.747l-3.129-4.06c-.56-.747-.793-1.306-.793-1.96V2.667c0-.839.374-1.54 1.447-1.632z"
              fill="#191919"
            />
          </g>
        </svg>
      );
    }

    case "siyuan": {
      const bg = grad("bg");
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          data-brand="siyuan"
        >
          <defs>
            <linearGradient
              id={bg}
              x1="0"
              y1="0"
              x2="0"
              y2="36"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#EA4B3A" />
              <stop offset="100%" stopColor="#C22A1E" />
            </linearGradient>
          </defs>
          <rect width="36" height="36" fill={`url(#${bg})`} />
          {/* 3D folded origami M ribbon in crisp white & rose-white */}
          <path d="M6.8 16.4 13.8 9.4v10.4l-7 7V16.4Z" fill="#FFFFFF" />
          <path d="M13.8 9.4 18 13.6v10.4l-4.2-4.2V9.4Z" fill="#FECACA" />
          <path d="M18 13.6 22.2 9.4v10.4L18 24V13.6Z" fill="#FFFFFF" />
          <path d="M22.2 9.4 29.2 16.4v10.4l-7-7V9.4Z" fill="#FECACA" />
        </svg>
      );
    }

    case "eagle": {
      const bg = grad("bg");
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          data-brand="eagle"
        >
          <defs>
            <linearGradient
              id={bg}
              x1="0"
              y1="0"
              x2="0"
              y2="36"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#1B94FF" />
              <stop offset="100%" stopColor="#0052D9" />
            </linearGradient>
          </defs>
          <rect width="36" height="36" fill={`url(#${bg})`} />
          {/* Soaring white eagle head & wing silhouette on vibrant Eagle blue */}
          <path
            d="M28.4 15.4c-.9-1-2.5-1.5-4.1-1.2-.9-3-3.9-5.3-7.7-5.7-3.6-.3-7.1 1-9.6 3.6 2.7-.6 5.5-.3 7.8.8-3.1.6-6 2.4-7.8 5.1 2.7-.8 5.5-.7 8 .3-2.8 1-5.1 3.1-6.3 5.9 2.6-1 5.4-1.1 8-.2-1 1.2-2.2 2.4-3.7 3.3 5-.2 9.3-3 11.3-7 .9-1.7 1.2-2.8 1.9-3.5.6-.6 1.4-.9 2.1-1 .7-.1 1.1-.7.7-1.4l-.6 1Z"
            fill="#FFFFFF"
          />
          <circle cx="20.7" cy="13.5" r="1.3" fill="#0052D9" />
        </svg>
      );
    }

    case "ankiconnect": {
      const bg = grad("bg");
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          data-brand="ankiconnect"
        >
          <defs>
            <linearGradient
              id={bg}
              x1="0"
              y1="0"
              x2="0"
              y2="36"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#3B8EFF" />
              <stop offset="100%" stopColor="#1D4ED8" />
            </linearGradient>
          </defs>
          <rect width="36" height="36" fill={`url(#${bg})`} />
          {/* Soft cyan glow star halo + crisp tilted white Anki star */}
          <g transform="rotate(-10 18 18)">
            <path
              d="M16.9 6.6a1.25 1.25 0 0 1 2.2 0l2.7 5.7a1.25 1.25 0 0 0 1 .7l6.2.7a1.25 1.25 0 0 1 .7 2.15l-4.6 4.2a1.25 1.25 0 0 0-.35 1.15l1.2 6.1a1.25 1.25 0 0 1-1.85 1.35l-5.5-3.05a1.25 1.25 0 0 0-1.2 0l-5.5 3.05a1.25 1.25 0 0 1-1.85-1.35l1.2-6.1a1.25 1.25 0 0 0-.35-1.15l-4.6-4.2a1.25 1.25 0 0 1 .7-2.15l6.2-.7a1.25 1.25 0 0 0 1-.7l2.7-5.7Z"
              fill="#7DD3FC"
              opacity="0.55"
              transform="translate(0 0.8) scale(1.04) translate(-0.7 -0.7)"
            />
            <path
              d="M16.9 7.6a1.15 1.15 0 0 1 2.2 0l2.45 5.2a1.15 1.15 0 0 0 .95.65l5.7.65a1.15 1.15 0 0 1 .65 2l-4.25 3.85a1.15 1.15 0 0 0-.35 1.05l1.1 5.6a1.15 1.15 0 0 1-1.7 1.25L18.6 25a1.15 1.15 0 0 0-1.2 0l-5.05 2.85a1.15 1.15 0 0 1-1.7-1.25l1.1-5.6a1.15 1.15 0 0 0-.35-1.05l-4.25-3.85a1.15 1.15 0 0 1 .65-2l5.7-.65a1.15 1.15 0 0 0 .95-.65L16.9 7.6Z"
              fill="#FFFFFF"
            />
          </g>
        </svg>
      );
    }

    // ── Sync Providers ──
    case "freshrss": {
      const bg = grad("bg");
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          data-brand="freshrss"
        >
          <defs>
            <linearGradient
              id={bg}
              x1="0"
              y1="0"
              x2="0"
              y2="36"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#007DE0" />
              <stop offset="100%" stopColor="#0052A3" />
            </linearGradient>
          </defs>
          <rect width="36" height="36" fill={`url(#${bg})`} />
          {/* Official FreshRSS multi-tone solid rings (filled annular paths) + white top-right RSS quarter arcs */}
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M18 7.6a10.4 10.4 0 1 0 0 20.8 10.4 10.4 0 0 0 0-20.8Zm0 2.6a7.8 7.8 0 1 1 0 15.6 7.8 7.8 0 0 1 0-15.6Z"
            fill="#60B7FF"
          />
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M18 11.6a6.4 6.4 0 1 0 0 12.8 6.4 6.4 0 0 0 0-12.8Zm0 2.5a3.9 3.9 0 1 1 0 7.8 3.9 3.9 0 0 1 0-7.8Z"
            fill="#60B7FF"
          />
          <path
            d="M18 7.6A10.4 10.4 0 0 1 28.4 18h-2.6A7.8 7.8 0 0 0 18 10.2V7.6Z"
            fill="#FFFFFF"
          />
          <path
            d="M18 11.6A6.4 6.4 0 0 1 24.4 18h-2.5A3.9 3.9 0 0 0 18 14.1v-2.5Z"
            fill="#FFFFFF"
          />
          <circle cx="18" cy="18" r="2.7" fill="#FFFFFF" />
        </svg>
      );
    }

    case "miniflux": {
      const bg = grad("bg");
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 36 36"
          fill="none"
          aria-hidden="true"
          data-brand="miniflux"
        >
          <defs>
            <linearGradient
              id={bg}
              x1="0"
              y1="0"
              x2="0"
              y2="36"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#2563EB" />
              <stop offset="100%" stopColor="#1E3A8A" />
            </linearGradient>
          </defs>
          <rect width="36" height="36" fill={`url(#${bg})`} />
          <path
            d="M8.4 26.8V9.2h3.8l5.8 9.2 5.8-9.2h3.8v17.6h-3.6V15.5l-5.1 7.8h-1.8l-5.1-7.8v11.3H8.4Z"
            fill="#FFFFFF"
          />
          <path d="M24 15.5v11.3h3.6V9.2h-3.8L24 15.5Z" fill="#93C5FD" />
        </svg>
      );
    }
  }
}
