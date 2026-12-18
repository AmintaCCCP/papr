import { resolveIntegrationIcon } from "../lib/integrations";
import Icon, { type IconName } from "./Icon";

/** The one place an integration icon is drawn: an uploaded image renders as
 *  `<img>`, a library name as `<Icon>`. Shared with the reader toolbar. */
export function IntegrationIcon({
  icon,
  fallback,
  size = 17,
}: {
  icon: string | undefined;
  fallback: IconName;
  size?: number;
}) {
  const resolved = resolveIntegrationIcon(icon, fallback);
  if (resolved.kind === "image") {
    return (
      <img
        className="integ-icon-img"
        src={resolved.src}
        alt=""
        width={size}
        height={size}
      />
    );
  }
  return <Icon name={resolved.name} size={size} />;
}
