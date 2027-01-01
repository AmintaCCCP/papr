import ankiconnectLogo from "../assets/logos/ankiconnect.png";
import cuboxLogo from "../assets/logos/cubox.png";
import eagleLogo from "../assets/logos/eagle.png";
import freshrssLogo from "../assets/logos/freshrss.png";
import instapaperLogo from "../assets/logos/instapaper.png";
import kuaishouLogo from "../assets/logos/kuaishou.png";
import minifluxLogo from "../assets/logos/miniflux.png";
import notionLogo from "../assets/logos/notion.png";
import obsidianLogo from "../assets/logos/obsidian.png";
import outlineLogo from "../assets/logos/outline.png";
import readeckLogo from "../assets/logos/readeck.png";
import readwiseLogo from "../assets/logos/readwise.png";
import rsshubLogo from "../assets/logos/rsshub.png";
import siyuanLogo from "../assets/logos/siyuan.png";
import xLogo from "../assets/logos/x.png";
import xiaohongshuLogo from "../assets/logos/xiaohongshu.png";
import youtubeLogo from "../assets/logos/youtube.png";
import zoteroLogo from "../assets/logos/zotero.png";
import type { BuiltinKey } from "../lib/integrations";

export type BrandLogoId =
  | "x"
  | "xiaohongshu"
  | "kuaishou"
  | "rsshub"
  | "youtube"
  | BuiltinKey
  | "freshrss"
  | "miniflux";

const BRAND_LOGO_SRC: Record<BrandLogoId, string> = {
  x: xLogo,
  xiaohongshu: xiaohongshuLogo,
  kuaishou: kuaishouLogo,
  rsshub: rsshubLogo,
  youtube: youtubeLogo,
  cubox: cuboxLogo,
  readwise: readwiseLogo,
  instapaper: instapaperLogo,
  outline: outlineLogo,
  readeck: readeckLogo,
  zotero: zoteroLogo,
  obsidian: obsidianLogo,
  notion: notionLogo,
  siyuan: siyuanLogo,
  eagle: eagleLogo,
  ankiconnect: ankiconnectLogo,
  freshrss: freshrssLogo,
  miniflux: minifluxLogo,
};

/**
 * Official product brand icons (App Store app icons and official repository
 * logos, bundled as 128×128 Retina PNGs) for Parsers, Built-in Integrations,
 * and Sync services. Outer rounding (`--radius-app-icon`) and adaptive inner
 * rim are applied by `.s-service .logo`.
 */
export default function BrandLogo({
  brand,
  size = 40,
}: {
  brand: BrandLogoId;
  size?: number;
}) {
  return (
    <img
      src={BRAND_LOGO_SRC[brand]}
      alt=""
      width={size}
      height={size}
      className="brand-logo-img"
      data-brand={brand}
      aria-hidden="true"
      draggable={false}
      decoding="async"
    />
  );
}
