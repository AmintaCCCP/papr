import BrandLogo from "./BrandLogo";

export type PlatformLogoId =
  "x" | "xiaohongshu" | "kuaishou" | "rsshub" | "youtube";

/** Official App Store / repository brand icons for the Parsers & Platform Auth cards. */
export default function PlatformLogo({
  platform,
  size = 40,
}: {
  platform: PlatformLogoId;
  size?: number;
}) {
  return <BrandLogo brand={platform} size={size} />;
}
