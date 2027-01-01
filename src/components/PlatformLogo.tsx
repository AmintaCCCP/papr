import BrandLogo from "./BrandLogo";

export type PlatformLogoId =
  "x" | "xiaohongshu" | "kuaishou" | "rsshub" | "youtube";

/** App Store style full-color brand icons for the Parsers & Platform Auth cards. */
export default function PlatformLogo({
  platform,
  size = 34,
}: {
  platform: PlatformLogoId;
  size?: number;
}) {
  return <BrandLogo brand={platform} size={size} />;
}
