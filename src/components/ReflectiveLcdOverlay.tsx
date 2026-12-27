import { useReflectiveLcd } from "../reflectiveLcd";

/**
 * Global non-interactive optical overlay for Reflective LCD mode.
 * Renders the 3px x 3px dot-matrix pixel grid and subtle diagonal polarizer
 * specular reflection layer. Renders nothing when Reflective LCD is off.
 */
export default function ReflectiveLcdOverlay() {
  const enabled = useReflectiveLcd((s) => s.enabled);
  const panel = useReflectiveLcd((s) => s.panel);

  if (!enabled) return null;

  return (
    <div
      className="lcd-overlay"
      data-testid="lcd-overlay"
      data-lcd-panel={panel}
      aria-hidden="true"
    >
      <div className="lcd-overlay-layer lcd-layer-matrix" />
      <div className="lcd-overlay-layer lcd-layer-polarizer" />
    </div>
  );
}
